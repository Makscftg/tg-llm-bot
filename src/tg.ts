import type { Env } from './types'
import type { SendTarget } from './target'
import { markdownToHtml } from './markdown'

type ChatRef = number | SendTarget

function chatRef(ref: ChatRef): SendTarget {
  return typeof ref === 'number' ? { chatId: ref } : ref
}

/** Только создающие вызовы Telegram принимают message_thread_id. */
function threadField(ref: ChatRef): { message_thread_id?: number } {
  const { threadId } = chatRef(ref)
  return threadId && threadId > 0 ? { message_thread_id: threadId } : {}
}

export class TelegramError extends Error {
  constructor(
    public method: string,
    public status: number,
    public description: string,
  ) {
    super(`${method}: ${status} ${description}`)
  }
}

export async function tgCall<T = unknown>(env: Env, method: string, payload: Record<string, unknown> = {}): Promise<T> {
  const base = (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '')

  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })

    let body: {
      ok?: boolean
      result?: T
      description?: string
      parameters?: { retry_after?: number }
    } = {}
    try {
      body = (await res.json()) as typeof body
    } catch {
      /* ignore */
    }

    // Telegram flood control: ждём столько, сколько просят, и пробуем снова.
    // Это дешевле, чем потерять финальный ответ из-за одной 429.
    if (res.status === 429 && attempt < 2) {
      const retry = Number(body.parameters?.retry_after ?? 1)
      await new Promise((resolve) => setTimeout(resolve, Math.min(5_000, Math.max(500, retry * 1_000))))
      continue
    }

    if (!res.ok || !body.ok) {
      throw new TelegramError(method, res.status, body.description ?? 'unknown error')
    }
    return body.result as T
  }

  throw new TelegramError(method, 429, 'too many requests')
}

/** Телеграм режет сообщения длиннее 4096 символов — режем по абзацам/строкам. */
export function chunkText(text: string, limit = 3800): string[] {
  const out: string[] = []
  let rest = text

  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n\n', limit)
    if (cut < limit * 0.4) cut = rest.lastIndexOf('\n', limit)
    if (cut < limit * 0.4) cut = rest.lastIndexOf(' ', limit)
    if (cut < limit * 0.4) cut = limit
    out.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).trimStart()
  }
  if (rest.length > 0) out.push(rest)
  return out
}

/** Отправка «как есть», без разметки. */
export async function sendPlain(
  env: Env,
  chat: ChatRef,
  text: string,
  opts: { replyTo?: number; keyboard?: unknown; limit?: number } = {},
): Promise<number | null> {
  const target = chatRef(chat)
  let lastId: number | null = null
  const parts = chunkText(text, opts.limit ?? 3800)
  for (let i = 0; i < parts.length; i++) {
    try {
      const res = await tgCall<{ message_id: number }>(env, 'sendMessage', {
        chat_id: target.chatId,
        ...threadField(target),
        text: parts[i],
        disable_web_page_preview: true,
        ...(opts.keyboard ? { reply_markup: opts.keyboard } : {}),
        ...(opts.replyTo && i === 0 ? { reply_to_message_id: opts.replyTo } : {}),
      })
      lastId = res?.message_id ?? lastId
    } catch (e) {
      console.error('sendMessage failed', e)
      return lastId
    }
  }
  return lastId
}

/**
 * Отправка markdown: конвертируем в Telegram HTML. Если Telegram не принял
 * разметку — отправляем тот же кусок обычным текстом, не теряя ответ.
 */
export async function sendMessage(
  env: Env,
  chat: ChatRef,
  markdown: string,
  opts: { replyTo?: number; keyboard?: unknown; strict?: boolean } = {},
): Promise<number | null> {
  const target = chatRef(chat)
  let lastId: number | null = null
  // конвертируем по кускам, чтобы разрезать markdown, а не HTML-теги
  const parts = chunkText(markdown, 3000)

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    const html = markdownToHtml(part)
    const base = {
      chat_id: target.chatId,
      ...threadField(target),
      disable_web_page_preview: true,
      ...(opts.keyboard ? { reply_markup: opts.keyboard } : {}),
      ...(opts.replyTo && i === 0 ? { reply_to_message_id: opts.replyTo } : {}),
    }

    if (html.length <= 4000) {
      try {
        const res = await tgCall<{ message_id: number }>(env, 'sendMessage', {
          ...base,
          text: html,
          parse_mode: 'HTML',
        })
        lastId = res?.message_id ?? lastId
        continue
      } catch (e) {
        console.error('sendHTML failed, fallback to plain', e)
      }
    }

    // слишком длинный HTML или отказ разметки — plain text
    const fallbackParts = chunkText(part, 3800)
    for (const fp of fallbackParts) {
      try {
        const res = await tgCall<{ message_id: number }>(env, 'sendMessage', { ...base, text: fp })
        lastId = res?.message_id ?? lastId
      } catch (e) {
        console.error('sendMessage fallback failed', e)
        return opts.strict ? null : lastId
      }
    }
  }
  return lastId
}

/**
 * Правка сообщения. Для стриминга передаём plain=true (HTML недописанной
 * markdown ломается на полуслове), финал — с разметкой.
 */
export async function editMessage(
  env: Env,
  chat: ChatRef,
  messageId: number,
  text: string,
  opts: { html?: boolean; keyboard?: unknown; plain?: boolean } = {},
): Promise<boolean> {
  const base = {
    chat_id: chatRef(chat).chatId,
    message_id: messageId,
    disable_web_page_preview: true,
    ...(opts.keyboard ? { reply_markup: opts.keyboard } : {}),
  }

  const asHtml = opts.html && !opts.plain
  const body = asHtml ? markdownToHtml(text) : text

  try {
    await tgCall(env, 'editMessageText', { ...base, text: body.slice(0, 4000), ...(asHtml ? { parse_mode: 'HTML' } : {}) })
    return true
  } catch (e) {
    // «message is not modified» — не ошибка для нас
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes('message is not modified')) return true
    console.error('editMessage failed', msg)

    if (asHtml) {
      try {
        await tgCall(env, 'editMessageText', { ...base, text: text.slice(0, 4000) })
        return true
      } catch {
        /* ниже сообщим false */
      }
    }
    return false
  }
}

/**
 * Отправка файла. Telegram принимает multipart/form-data, FormData в Workers есть.
 * caption ограничен 1024 символами, parse_mode — HTML.
 */
export async function sendDocument(
  env: Env,
  chat: ChatRef,
  filename: string,
  content: string,
  opts: { caption?: string; mime?: string } = {},
): Promise<number | null> {
  const target = chatRef(chat)
  const base = (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '')
  const form = new FormData()
  form.append('chat_id', String(target.chatId))
  if (target.threadId && target.threadId > 0) form.append('message_thread_id', String(target.threadId))
  form.append(
    'document',
    new Blob([content], { type: opts.mime ?? 'text/markdown; charset=utf-8' }),
    filename,
  )
  if (opts.caption) {
    form.append('caption', opts.caption.slice(0, 1024))
    form.append('parse_mode', 'HTML')
  }

  try {
    const res = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, {
      method: 'POST',
      body: form,
    })
    const body = (await res.json()) as { ok?: boolean; result?: { message_id: number }; description?: string }
    if (!res.ok || !body.ok) {
      console.error('sendDocument failed', body.description)
      return null
    }
    return body.result?.message_id ?? null
  } catch (e) {
    console.error('sendDocument error', e)
    return null
  }
}

/**
 * Скачивает файл из Telegram и возвращает data URL для API модели.
 * Лимит — 4 МБ: у vision-моделей всё равно ужимается до мегабайта,
 * а KV-значение не должно раздуваться.
 */
export async function downloadTelegramFile(
  env: Env,
  fileId: string,
  maxBytes = 4 * 1024 * 1024,
): Promise<{ dataUrl: string; mime: string; size: number } | { error: string }> {
  const base = (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '')
  // https://api.telegram.org/file/bot<token>/<file_path>
  const fileUrlBase = `${base}/file/bot${env.TELEGRAM_BOT_TOKEN}/`

  try {
    const info = await tgCall<{ file_path?: string; file_size?: number }>(env, 'getFile', { file_id: fileId })
    if (!info?.file_path) return { error: 'Telegram не отдал путь к файлу' }
    if (info.file_size && info.file_size > maxBytes) {
      return { error: `файл больше ${Math.round(maxBytes / 1024 / 1024)} МБ` }
    }

    const res = await fetch(`${fileUrlBase}${info.file_path}`)
    if (!res.ok) return { error: `не удалось скачать файл (${res.status})` }

    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > maxBytes) {
      return { error: `файл больше ${Math.round(maxBytes / 1024 / 1024)} МБ` }
    }

    // Telegram отдаёт application/octet-stream — доверять заголовку нельзя.
    // Формат определяем по сигнатуре файла, иначе vision-API отвечает 422.
    const fromHeader = res.headers.get('content-type')?.split(';')[0] ?? ''
    const mime = fromHeader.startsWith('image/') ? fromHeader : sniffMime(buf) ?? guessMime(info.file_path)

    return { dataUrl: `data:${mime};base64,${base64(buf)}`, mime, size: buf.byteLength }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/** Формат по magic bytes. */
export function sniffMime(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif'

  const riff = String.fromCharCode(...bytes.slice(0, 4))
  const webp = String.fromCharCode(...bytes.slice(8, 12))
  if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp'

  const brand = String.fromCharCode(...bytes.slice(4, 12))
  if (brand.startsWith('ftyp') && /heic|heix|mif1|msf1/.test(brand.slice(4))) return 'image/heic'

  return null
}

/**
 * Скачивает файл как байты — для аудио и документов, где MIME не важен.
 */
export async function downloadRaw(
  env: Env,
  fileId: string,
  maxBytes = 20 * 1024 * 1024,
): Promise<{ bytes: Uint8Array; size: number } | { error: string }> {
  const base = (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '')
  const fileUrlBase = `${base}/file/bot${env.TELEGRAM_BOT_TOKEN}/`

  try {
    const info = await tgCall<{ file_path?: string; file_size?: number }>(env, 'getFile', { file_id: fileId })
    if (!info?.file_path) return { error: 'Telegram не отдал путь к файлу' }
    if (info.file_size && info.file_size > maxBytes) {
      return { error: `файл больше ${Math.round(maxBytes / 1024 / 1024)} МБ` }
    }

    const res = await fetch(`${fileUrlBase}${info.file_path}`)
    if (!res.ok) return { error: `не удалось скачать файл (${res.status})` }

    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      return { error: `файл больше ${Math.round(maxBytes / 1024 / 1024)} МБ` }
    }
    return { bytes, size: bytes.byteLength }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * Приводит сохранённый data URL к картинке: старые записи могли попасть
 * в KV с application/octet-stream.
 */
export function normalizeImageDataUrl(dataUrl: string): string {
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(dataUrl)
  if (!m) return dataUrl

  const [, mime, payload] = m
  if (mime!.startsWith('image/')) return dataUrl

  try {
    const bytes = Uint8Array.from(atob(payload!.slice(0, 64)), (c) => c.charCodeAt(0))
    const sniffed = sniffMime(bytes)
    if (sniffed) return `data:${sniffed};base64,${payload}`
  } catch {
    /* оставляем как есть */
  }
  return dataUrl
}

function guessMime(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase()
  const map: Record<string, string> = {
    png: 'image/png',
    webp: 'image/webp',
    gif: 'image/gif',
    heic: 'image/heic',
  }
  return map[ext ?? ''] ?? 'image/jpeg'
}

function base64(bytes: Uint8Array): string {
  let out = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(out)
}

export async function sendTyping(env: Env, chat: ChatRef): Promise<void> {
  try {
    await tgCall(env, 'sendChatAction', {
      chat_id: chatRef(chat).chatId,
      ...threadField(chat),
      action: 'typing',
    })
  } catch {
    /* не критично */
  }
}

export async function answerCallback(env: Env, id: string, text?: string): Promise<void> {
  try {
    await tgCall(env, 'answerCallbackQuery', { callback_query_id: id, ...(text ? { text } : {}) })
  } catch {
    /* не критично */
  }
}

export async function deleteMessage(env: Env, chat: ChatRef, messageId: number): Promise<void> {
  try {
    await tgCall(env, 'deleteMessage', { chat_id: chatRef(chat).chatId, message_id: messageId })
  } catch {
    /* в группах может не хватить прав — не критично */
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
