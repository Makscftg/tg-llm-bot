import type { Env, TgUser } from './types'
import { sendMessage } from './tg'

export type AccessStatus = 'pending' | 'approved' | 'rejected'

export interface AccessEntry {
  userId: number
  status: AccessStatus
  at: number
  username?: string
  firstName?: string
  chatId?: number
}

const kAccess = (id: number | string) => `access:${id}`
const kGlobal = (hour: string) => `rl:g:${hour}`

/** Лимиты против спама заявками */
export const MAX_REQUESTS_PER_HOUR = 8
const PENDING_TTL = 60 * 60 * 24 * 7
const REJECTED_TTL = 60 * 60 * 24 * 30

/* ------------------------------ админ ------------------------------ */

export function adminId(env: Env): number | null {
  const raw = (env.ADMIN_USER_ID || '').trim()
  if (!raw) return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function adminUsername(env: Env): string | null {
  const raw = (env.ADMIN_USERNAME || '').trim().replace(/^@/, '')
  return raw ? raw.toLowerCase() : null
}

export function isAdmin(env: Env, user: TgUser | number): boolean {
  const id = typeof user === 'number' ? user : user.id
  const name = typeof user === 'number' ? undefined : user.username?.toLowerCase()

  const idCfg = adminId(env)
  if (idCfg !== null) {
    if (id === idCfg) return true
    // id задан явно — username больше не учитываем, чтобы не пускать тёзок
    return false
  }

  const nameCfg = adminUsername(env)
  if (nameCfg) return name === nameCfg
  return false
}

export function adminConfigured(env: Env): boolean {
  return adminId(env) !== null || adminUsername(env) !== null
}

/* ------------------------------ доступ ------------------------------ */

export async function getAccess(env: Env, userId: number): Promise<AccessEntry | null> {
  const raw = await env.STATE.get(kAccess(userId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as AccessEntry
  } catch {
    return null
  }
}

async function putAccess(env: Env, entry: AccessEntry): Promise<void> {
  const ttl =
    entry.status === 'pending' ? PENDING_TTL : entry.status === 'rejected' ? REJECTED_TTL : undefined
  await env.STATE.put(kAccess(entry.userId), JSON.stringify(entry), ttl ? { expirationTtl: ttl } : {})
}

function staticAllowed(env: Env, userId: number): boolean {
  return (env.ALLOWED_USERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(String(userId))
}

export async function isAllowed(env: Env, user: TgUser): Promise<boolean> {
  if (isAdmin(env, user)) return true
  if (staticAllowed(env, user.id)) return true
  const entry = await getAccess(env, user.id)
  return entry?.status === 'approved'
}

/* ------------------------------ заявки ------------------------------ */

export type RequestResult =
  | 'created'
  | 'pending'
  | 'rejected'
  | 'limited'
  | 'noadmin'
  | 'approved'

function hourKey(now = Date.now()): string {
  const d = new Date(now)
  return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}-${d.getUTCHours()}`
}

async function bumpGlobal(env: Env): Promise<boolean> {
  const key = kGlobal(hourKey())
  const raw = await env.STATE.get(key)
  const count = Number(raw || 0)
  if (count >= MAX_REQUESTS_PER_HOUR) return false
  await env.STATE.put(key, String(count + 1), { expirationTtl: 60 * 60 * 3 })
  return true
}

/**
 * Создаёт заявку и уведомляет админа. Повторные сообщения от того же
 * пользователя не плодят уведомления: пока заявка pending — новых нет.
 */
export async function requestAccess(
  env: Env,
  user: TgUser,
  chatId: number,
): Promise<{ result: RequestResult; entry: AccessEntry | null }> {
  const existing = await getAccess(env, user.id)
  if (existing?.status === 'approved') return { result: 'approved', entry: existing }
  if (existing?.status === 'pending') {
    // обновим имя, но админа не дёргаем
    await putAccess(env, { ...existing, username: user.username, firstName: user.first_name })
    return { result: 'pending', entry: { ...existing, username: user.username, firstName: user.first_name } }
  }
  if (existing?.status === 'rejected') return { result: 'rejected', entry: existing }

  const admin = adminId(env)
  if (admin === null) return { result: 'noadmin', entry: null }

  if (!(await bumpGlobal(env))) return { result: 'limited', entry: null }

  const entry: AccessEntry = {
    userId: user.id,
    status: 'pending',
    at: Date.now(),
    username: user.username,
    firstName: user.first_name,
    chatId,
  }
  await putAccess(env, entry)
  await notifyAdmin(env, entry)
  return { result: 'created', entry }
}

async function notifyAdmin(env: Env, entry: AccessEntry): Promise<void> {
  const admin = adminId(env)
  if (admin === null) return

  const who = entry.username ? `@${entry.username}` : entry.firstName || 'без имени'
  const text = [
    '🔔 Заявка на доступ',
    '',
    `Имя: ${entry.firstName ?? '—'}`,
    `Username: ${entry.username ? `@${entry.username}` : '—'}`,
    `ID: ${entry.userId}`,
    `Профиль: tg://user?id=${entry.userId}`,
    `Время: ${new Date(entry.at).toISOString()}`,
    '',
    `Разрешить ${who} пользоваться ботом?`,
  ].join('\n')

  const keyboard = {
    inline_keyboard: [
      [
        { text: '✅ Разрешить', callback_data: `ap:${entry.userId}` },
        { text: '❌ Отклонить', callback_data: `rj:${entry.userId}` },
      ],
    ],
  }

  try {
    await sendMessage(env, admin, text, { keyboard })
  } catch (e) {
    console.error('не удалось уведомить админа', e)
  }
}

export async function approveUser(env: Env, userId: number): Promise<AccessEntry | null> {
  const existing = await getAccess(env, userId)
  const entry: AccessEntry = {
    userId,
    status: 'approved',
    at: Date.now(),
    username: existing?.username,
    firstName: existing?.firstName,
    chatId: existing?.chatId ?? userId,
  }
  await putAccess(env, entry)

  try {
    await sendMessage(env, userId, '✅ Доступ открыт. Напишите /help — покажу, что умею.')
  } catch {
    /* пользователь мог не начинать диалог */
  }
  return entry
}

export async function rejectUser(env: Env, userId: number): Promise<AccessEntry | null> {
  const existing = await getAccess(env, userId)
  const entry: AccessEntry = {
    userId,
    status: 'rejected',
    at: Date.now(),
    username: existing?.username,
    firstName: existing?.firstName,
    chatId: existing?.chatId ?? userId,
  }
  await putAccess(env, entry)

  try {
    await sendMessage(env, userId, '🚫 Доступ отклонён администратором.')
  } catch {
    /* не критично */
  }
  return entry
}

export async function removeUser(env: Env, userId: number): Promise<void> {
  await env.STATE.delete(kAccess(userId))
}

export async function listAccess(env: Env, status?: AccessStatus): Promise<AccessEntry[]> {
  const out: AccessEntry[] = []
  let cursor: string | undefined
  do {
    const page = await env.STATE.list({ prefix: 'access:', cursor })
    for (const key of page.keys) {
      const raw = await env.STATE.get(key.name)
      if (!raw) continue
      try {
        const entry = JSON.parse(raw) as AccessEntry
        if (!status || entry.status === status) out.push(entry)
      } catch {
        /* битая запись — пропускаем */
      }
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
  return out.sort((a, b) => b.at - a.at)
}
