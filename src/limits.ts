import type { Env, UserState } from './types'

/**
 * Два независимых ограничения:
 *  - maxOut — потолок токенов в ОТВЕТЕ (влияет на время генерации);
 *  - maxCtx — сколько токенов истории уходит во ВХОД.
 *
 * Админ может поднимать оба, остальные — только в пределах дефолтов.
 */

export const DEFAULT_MAX_OUT = 8_192
export const ADMIN_MAX_OUT = 200_000
export const DEFAULT_MAX_CTX = 8_000
export const ADMIN_DEFAULT_MAX_CTX = 120_000
export const ADMIN_MAX_CTX = 200_000

/** Ниже этого в ответе смысла нет */
const MIN_LIMIT = 256

/** Предел ручного бюджета размышлений */
export const REASONING_BUDGET_MAX = 200_000

export interface Limits {
  maxOut: number
  maxCtx: number
  /** Крупные ответы разрешены без подтверждения */
  big: boolean
  /** Ответ «большой» и требует подтверждения */
  needsConfirm: boolean
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function resolveLimits(env: Env, user: UserState, isAdmin: boolean): Limits {
  const admin = isAdmin

  const maxOutDefault = DEFAULT_MAX_OUT
  const maxOutCeiling = admin ? ADMIN_MAX_OUT : DEFAULT_MAX_OUT
  const maxOut = clamp(Number(user.maxOut ?? maxOutDefault) || maxOutDefault, MIN_LIMIT, maxOutCeiling)

  const ctxDefault = admin ? ADMIN_DEFAULT_MAX_CTX : DEFAULT_MAX_CTX
  const ctxCeiling = admin ? ADMIN_MAX_CTX : DEFAULT_MAX_CTX
  const maxCtx = clamp(Number(user.maxCtx ?? ctxDefault) || ctxDefault, MIN_LIMIT, ctxCeiling)

  const big = admin && user.big === true
  const needsConfirm = admin && maxOut > DEFAULT_MAX_OUT && !big

  return { maxOut, maxCtx, big, needsConfirm }
}

/** Приблизительно: 1 токен ≈ 3.2 символа для русского текста */
export const CHARS_PER_TOKEN = 3.2

export function charsForTokens(tokens: number): number {
  return Math.floor(tokens * CHARS_PER_TOKEN)
}

export function formatNumber(n: number): string {
  return n.toLocaleString('ru-RU')
}
