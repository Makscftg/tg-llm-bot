/**
 * Доступ к внешним страницам из воркера.
 *
 * Главное — безопасность: URL приходит от пользователя, поэтому блокируем
 * локальные адреса и метаданные облака, а редиректы проверяем на каждом шаге.
 * Иначе бот превратится в SSRF-прокси внутрь сети Cloudflare.
 */

const MAX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 3
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

export class WebError extends Error {
  constructor(
    message: string,
    public status = 0,
  ) {
    super(message)
  }
}

/** Локальные и служебные адреса, куда боту ходить нельзя. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')

  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true
  }
  if (h === 'metadata.google.internal' || h === '169.254.169.254') return true

  // IPv4-литералы
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true
    return false
  }

  // IPv6
  if (h === '::1' || h === '::') return true
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true // fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true // fe80::/10
  if (h.startsWith('::ffff:')) return isPrivateHost(h.slice(7))

  return false
}

export function assertPublicUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new WebError('это не похоже на ссылку')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError('поддерживаются только http и https')
  }
  if (isPrivateHost(url.hostname)) {
    throw new WebError('ссылки на локальные адреса запрещены')
  }
  return url
}

export interface FetchedPage {
  url: string
  status: number
  contentType: string
  bytes: number
  body: string
  /** Прошли ли через редиректы */
  redirected: boolean
}

/** Скачивает страницу: проверка каждого редиректа, лимит размера, таймаут. */
export async function fetchPage(
  rawUrl: string,
  opts: { maxBytes?: number; timeoutMs?: number; accept?: string } = {},
): Promise<FetchedPage> {
  const maxBytes = opts.maxBytes ?? MAX_BYTES
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000)

  let url = assertPublicUrl(rawUrl)
  let redirected = false

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), Math.max(1000, deadline - Date.now()))

    let res: Response
    try {
      res = await fetch(url.toString(), {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': UA,
          accept: opts.accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
          'accept-language': 'ru,en;q=0.7',
        },
      })
    } catch (e) {
      clearTimeout(timer)
      throw new WebError(e instanceof Error && e.name === 'AbortError' ? 'сайт не ответил вовремя' : `не удалось подключиться: ${(e as Error).message}`)
    } finally {
      clearTimeout(timer)
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      await res.body?.cancel()
      if (!location) throw new WebError(`редирект без адреса (${res.status})`, res.status)
      url = assertPublicUrl(new URL(location, url).toString())
      redirected = true
      continue
    }

    if (!res.ok) {
      await res.body?.cancel()
      throw new WebError(`сайт ответил ${res.status}`, res.status)
    }

    const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim()
    const declared = Number(res.headers.get('content-length') ?? '0')
    if (declared > maxBytes) {
      await res.body?.cancel()
      throw new WebError(`страница слишком большая (${Math.round(declared / 1024 / 1024)} МБ)`)
    }

    const { text, bytes } = await readCapped(res, maxBytes)
    return { url: url.toString(), status: res.status, contentType, bytes, body: text, redirected }
  }

  throw new WebError('слишком много редиректов')
}

async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
  if (!res.body) return { text: await res.text(), bytes: 0 }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))))
      await reader.cancel()
      break
    }
    chunks.push(value)
  }

  const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }

  return { text: new TextDecoder('utf-8').decode(merged), bytes: merged.byteLength }
}

export function isHtml(contentType: string, body: string): boolean {
  if (contentType.includes('html')) return true
  if (contentType.includes('json') || contentType.includes('plain') || contentType.includes('markdown')) return false
  return /<html|<body|<article/i.test(body.slice(0, 2000))
}
