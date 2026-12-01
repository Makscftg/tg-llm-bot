import { parseHTML } from 'linkedom'
import { Readability } from '@mozilla/readability'

export interface Extracted {
  title: string
  text: string
  siteName: string
  /** true — Readability не нашла статью, отдали выжимку из всего документа */
  fallback: boolean
}

/**
 * Вытаскивает читаемый текст из HTML: Readability отбрасывает меню, футеры и
 * рекламу. Если разбор не удался (например, страница — список ссылок),
 * падаем на простую очистку, чтобы не вернуть пустоту.
 */
export function extractReadable(html: string, url: string): Extracted {
  const { document } = parseHTML(html)

  try {
    // Readability мутирует документ, поэтому работаем с копией строки
    // linkedom даёт DOM, достаточный для Readability; типы у них разные
    const article = new Readability(document as any, {
      charThreshold: 120,
      keepClasses: false,
    }).parse()

    if (article && article.textContent && article.textContent.trim().length > 80) {
      return {
        title: (article.title || '').trim(),
        text: normalize(article.textContent),
        siteName: (article.siteName || hostOf(url)).trim(),
        fallback: false,
      }
    }
  } catch {
    /* ниже — запасной путь */
  }

  const body = document.body
  const junk = body?.querySelectorAll('script,style,noscript,svg,iframe,form,nav,footer,aside,header')
  for (const el of Array.from((junk ?? []) as ArrayLike<{ remove(): void }>)) {
    el.remove()
  }

  return {
    title: (document.querySelector('title')?.textContent || '').trim(),
    text: normalize(body?.textContent || ''),
    siteName: hostOf(url),
    fallback: true,
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

function normalize(text: string): string {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Обрезает текст по границе абзаца, добавляя пометку. */
export function clipText(text: string, limit: number): string {
  if (text.length <= limit) return text
  const cut = text.lastIndexOf('\n\n', limit)
  const at = cut > limit * 0.6 ? cut : limit
  return `${text.slice(0, at).trimEnd()}\n\n[…текст сокращён, всего ${text.length.toLocaleString('ru-RU')} символов]`
}
