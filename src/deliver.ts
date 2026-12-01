import type { Env } from './types'
import { markdownToHtml } from './markdown'

/** До скольких символов ответ идёт одним сообщением */
export const SINGLE_LIMIT = 3800
/** До скольких — пачкой не более BATCH_MAX_MESSAGES сообщений */
export const BATCH_LIMIT = 12_000
export const BATCH_MAX_MESSAGES = 3
/** Telegram не примет документ больше этого (у нас сильно меньше) */
const MAX_FILE_BYTES = 45 * 1024 * 1024

export type DeliveryMode = 'single' | 'batch' | 'file'

export interface DeliveryPlan {
  mode: DeliveryMode
  parts: string[]
}

/**
 * Разбивает текст на N примерно равных кусков по границам абзацев,
 * чтобы не рвать код и таблицы.
 */
export function splitBalanced(text: string, parts: number): string[] {
  if (parts <= 1) return [text]

  const target = Math.ceil(text.length / parts)
  const out: string[] = []
  let rest = text

  while (rest.length > 0 && out.length < parts - 1) {
    const window = rest.slice(0, target + Math.floor(target * 0.3))
    let cut = window.lastIndexOf('\n\n', target)
    if (cut < target * 0.4) cut = window.lastIndexOf('\n', target)
    if (cut < target * 0.4) cut = window.lastIndexOf(' ', target)
    if (cut < target * 0.4) cut = target
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest.length > 0) out.push(rest)
  return out
}

/** Политика доставки из ТЗ: ≤3.8К — одно, ≤12К — до 3 сообщений, больше — файл. */
export function planDelivery(text: string): DeliveryPlan {
  const trimmed = text.trim()
  if (trimmed.length <= SINGLE_LIMIT) return { mode: 'single', parts: [trimmed] }

  const html = markdownToHtml(trimmed)
  if (trimmed.length <= BATCH_LIMIT && html.length <= SINGLE_LIMIT * BATCH_MAX_MESSAGES) {
    return { mode: 'batch', parts: splitBalanced(trimmed, BATCH_MAX_MESSAGES) }
  }

  return { mode: 'file', parts: [trimmed] }
}

export function fileSafe(text: string): string {
  const size = new TextEncoder().encode(text).length
  if (size <= MAX_FILE_BYTES) return text
  const cut = Math.floor(text.length * (MAX_FILE_BYTES / size))
  return `${text.slice(0, cut)}\n\n--- обрезано по лимиту файла ---`
}

export function timestamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}`
}

export function humanSize(text: string): string {
  const bytes = new TextEncoder().encode(text).length
  if (bytes < 1024) return `${bytes} Б`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`
  return `${(bytes / 1024 / 1024).toFixed(2)} МБ`
}

export interface EnvLike {
  env: Env
}
