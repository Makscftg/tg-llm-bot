import type { Env } from './types'
import { fetchPage } from './webtools'

export interface SearchResult {
  title: string
  url: string
  snippet: string
}

export interface SearchResponse {
  provider: 'google' | 'bing' | 'none'
  results: SearchResult[]
  /** Что пошло не так, если результатов нет */
  note?: string
}

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

/** Декодирует ссылку Bing: /ck/a?...&u=a1<base64url>. */
export function decodeBingUrl(href: string): string {
  try {
    const u = new URL(href)
    const raw = u.searchParams.get('u')
    if (u.hostname.endsWith('bing.com') && raw?.startsWith('a1')) {
      const b64 = raw.slice(2).replace(/-/g, '+').replace(/_/g, '/')
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
      return atob(padded)
    }
    return href
  } catch {
    return href
  }
}

function cleanText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Поиск в интернете. Порядок:
 *   1. Google Programmable Search — если заданы GOOGLE_CSE_KEY и GOOGLE_CSE_CX
 *      (официальный API, 100 запросов в день бесплатно);
 *   2. Bing (HTML) — без ключей, но разметка может поменяться;
 *   3. ничего — честно сообщаем, что поиск не настроен.
 */
export async function searchWeb(env: Env, query: string): Promise<SearchResponse> {
  const q = query.trim().slice(0, 300)
  if (!q) return { provider: 'none', results: [], note: 'пустой запрос' }

  if (env.GOOGLE_CSE_KEY && env.GOOGLE_CSE_CX) {
    const google = await searchGoogle(env, q)
    if (google.results.length > 0) return google
    const bing = await searchBing(q)
    if (bing.results.length > 0) return { ...bing, note: google.note }
    return { provider: 'none', results: [], note: google.note ?? bing.note }
  }

  return searchBing(q)
}

async function searchGoogle(env: Env, q: string): Promise<SearchResponse> {
  const url = new URL('https://www.googleapis.com/customsearch/v1')
  url.searchParams.set('key', env.GOOGLE_CSE_KEY!)
  url.searchParams.set('cx', env.GOOGLE_CSE_CX!)
  url.searchParams.set('q', q)
  url.searchParams.set('num', '6')

  try {
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(12_000) })
    const raw = await res.text()
    if (!res.ok) return { provider: 'google', results: [], note: `Google ответил ${res.status}` }

    const data = JSON.parse(raw) as { items?: Array<{ title: string; link: string; snippet: string }> }
    return {
      provider: 'google',
      results: (data.items ?? []).map((i) => ({
        title: cleanText(i.title),
        url: i.link,
        snippet: cleanText(i.snippet ?? ''),
      })),
    }
  } catch (e) {
    return { provider: 'google', results: [], note: `Google недоступен: ${(e as Error).message}` }
  }
}

/**
 * Bing без ключа. Проверено на egress Cloudflare: результаты релевантные,
 * ссылки декодируются из /ck/a?u=a1…
 */
async function searchBing(q: string): Promise<SearchResponse> {
  try {
    const page = await fetchPage(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=ru`, {
      timeoutMs: 15_000,
      accept: 'text/html',
    })

    const results: SearchResult[] = []
    const blocks = page.body.split('<li class="b_algo"').slice(1)

    for (const block of blocks) {
      const link = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
      if (!link) continue

      const url = decodeBingUrl(link[1]!)
      if (!/^https?:/i.test(url)) continue
      if (/bing\.com|microsoft\.com\/.*bing|go\.microsoft\.com/i.test(new URL(url).hostname)) continue

      const snippet = /<p[^>]*>([\s\S]*?)<\/p>/.exec(block)

      results.push({
        title: cleanText(link[2]!),
        url,
        snippet: cleanText(snippet?.[1] ?? ''),
      })
      if (results.length >= 6) break
    }

    if (results.length === 0) {
      return {
        provider: 'bing',
        results: [],
        note: 'поисковик вернул страницу без результатов — вероятно, временная блокировка',
      }
    }

    return { provider: 'bing', results }
  } catch (e) {
    return { provider: 'bing', results: [], note: (e as Error).message }
  }
}

/** Быстрая справка: описания статьи в Википедии, если поиск недоступен. */
export async function wikiSearch(query: string, lang = 'ru'): Promise<SearchResult[]> {
  try {
    const url = new URL(`https://${lang}.wikipedia.org/w/api.php`)
    url.searchParams.set('action', 'query')
    url.searchParams.set('list', 'search')
    url.searchParams.set('srsearch', query)
    url.searchParams.set('format', 'json')
    url.searchParams.set('srlimit', '5')

    const res = await fetch(url.toString(), {
      headers: { 'user-agent': UA, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return []

    const data = (await res.json()) as { query?: { search?: Array<{ title: string; snippet: string }> } }
    return (data.query?.search ?? []).map((s) => ({
      title: s.title,
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title.replace(/ /g, '_'))}`,
      snippet: cleanText(s.snippet ?? ''),
    }))
  } catch {
    return []
  }
}
