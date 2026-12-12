import type { Env } from './types'

/**
 * Метки времени в промпте.
 *
 * Workers работает в UTC, поэтому часовой пояс задаётся явно через BOT_TZ
 * (IANA: Europe/Moscow, Asia/Yekaterinburg, …). Если значение пустое или
 * невалидное — безопасный фолбэк на UTC, чтобы не уронить генерацию.
 *
 * Формат метки: [12.12.2026, 14:03]. У вопросов пользователя добавляется
 * пауза с прошлого вопроса: «· +2 ч 15 мин». В текущем сообщении при
 * задержке в очереди добавляется «· сейчас ЧЧ:ММ».
 */

export const DEFAULT_TZ = 'Europe/Moscow'
const FALLBACK_TZ = 'UTC'

/** Паузы короче этого не показываем: «+5 с» — шум, а не смысл. */
const GAP_MIN_MS = 30_000
/** Если сообщение ждало в очереди дольше — показываем «сейчас». */
const NOW_THRESHOLD_MS = 2 * 60_000

const formatters = new Map<string, Intl.DateTimeFormat | null>()

function formatter(tz: string): Intl.DateTimeFormat | null {
  const cached = formatters.get(tz)
  if (cached !== undefined) return cached

  let result: Intl.DateTimeFormat | null = null
  try {
    result = new Intl.DateTimeFormat('ru-RU', {
      timeZone: tz,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
  } catch {
    result = null
  }
  formatters.set(tz, result)
  return result
}

/** Действительный часовой пояс или UTC, если BOT_TZ задан неверно. */
export function timeZone(env: Env): string {
  const wanted = (env.BOT_TZ || DEFAULT_TZ).trim()
  return formatter(wanted) ? wanted : FALLBACK_TZ
}

function partsOf(ms: number, env: Env): Record<string, string> {
  const tz = timeZone(env)
  const fmt = formatter(tz) ?? formatter(FALLBACK_TZ)!
  const out: Record<string, string> = {}
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') out[part.type] = part.value
  }
  return out
}

/** 12.12.2026, 14:03 — в часовом поясе бота. */
export function formatStamp(ms: number, env: Env): string {
  const p = partsOf(ms, env)
  return `${p.day}.${p.month}.${p.year}, ${p.hour}:${p.minute}`
}

/** 14:03 — только время, для пометки «сейчас». */
export function formatClock(ms: number, env: Env): string {
  const p = partsOf(ms, env)
  return `${p.hour}:${p.minute}`
}

/** Человеческая длительность: 40 с, 5 мин, 2 ч 15 мин, 3 дн 4 ч. */
export function formatGap(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} с`

  const min = Math.round(sec / 60)
  if (min < 60) return `${min} мин`

  const hours = Math.floor(min / 60)
  const restMin = min % 60
  if (hours < 24) return restMin > 0 ? `${hours} ч ${restMin} мин` : `${hours} ч`

  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours > 0 ? `${days} дн ${restHours} ч` : `${days} дн`
}

function gapSuffix(gapMs: number | null | undefined): string {
  return gapMs && gapMs >= GAP_MIN_MS ? ` · +${formatGap(gapMs)}` : ''
}

/** Метка сообщения истории: [12.12.2026, 14:03 · +5 мин]. */
export function historyPrefix(ms: number, env: Env, gapMs?: number | null): string {
  return `[${formatStamp(ms, env)}${gapSuffix(gapMs)}]`
}

/**
 * Метка текущего вопроса. Время отправки известно из Telegram, а если
 * сообщение долго ждало в очереди — добавляем фактическое «сейчас».
 */
export function currentPrefix(
  sentAt: number,
  now: number,
  env: Env,
  gapMs?: number | null,
): string {
  let stamp = formatStamp(sentAt, env)
  stamp += gapSuffix(gapMs)
  if (now - sentAt >= NOW_THRESHOLD_MS) stamp += ` · сейчас ${formatClock(now, env)}`
  return `[${stamp}]`
}

/**
 * Статическая часть системного промпта: расшифровка меток. Не содержит
 * текущего времени намеренно — иначе начало промпта менялось бы на каждом
 * запросе и ломался бы кеш провайдера.
 */
export function timeHint(env: Env): string {
  const tz = timeZone(env)
  return [
    `Каждое сообщение начинается с метки в квадратных скобках — дата и время отправки в часовом поясе ${tz}: [ДД.ММ.ГГГГ, ЧЧ:ММ].`,
    'У сообщений пользователя пометка «· +…» означает, сколько времени прошло с его предыдущего сообщения.',
    'У текущего сообщения пометка «· сейчас ЧЧ:ММ» — фактическое время на момент ответа.',
    'Опирайся на эти метки, если вопрос зависит от даты, времени суток или паузы между сообщениями.',
    'Не упоминай время в ответе, если пользователь сам об этом не спрашивает.',
  ].join(' ')
}
