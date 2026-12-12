import type { ChatMsg, Dialog, DialogMeta, Env, ThinkLevel, UserState } from './types'
import { getProviders, isChatModel, visionByName } from './providers'
import { open, seal } from './crypto'

/**
 * Хранилище бота: D1 — основное состояние, KV — только кэши, антиспам
 * и картинки (см. комментарии в wrangler.toml).
 *
 * Первый доступ к чату лениво переносит его из старого KV:
 * user:<chatId>, dlg:<chatId>:<dialogId>, chat:<chatId> (совсем старая схема).
 * После переноса читаем и пишем только D1.
 */

const IMG_TTL = 60 * 60 * 24 * 7
const MODELS_TTL = 60 * 60 * 24

const kUser = (chatId: number | string) => `user:${chatId}`
const kDialog = (chatId: number | string, id: string) => `dlg:${chatId}:${id}`
/** Старая схема «один контекст на чат» — читаем только для миграции */
const kLegacy = (chatId: number | string) => `chat:${chatId}`
const kKey = (provider: string) => `key:${provider}`
const kModels = (provider: string) => `models:${provider}`
const kImage = (chatId: number | string, id: string) => `img:${chatId}:${id}`
const kVisionOverride = (provider: string, model: string) => `vision:${provider}:${model}`

/** D1 не любит гигантские батчи — режем по 50 стейтментов. */
const BATCH_CHUNK = 50

/**
 * Схема создаётся лениво: у токена деплоя нет D1:Edit, поэтому
 * `wrangler d1 migrations apply --remote` может быть недоступен.
 * 0002 идемпотентна, а 0003 (ALTER TABLE) здесь продублирована с проверкой
 * колонки через PRAGMA: повторный ALTER упал бы, поэтому спрашиваем схему.
 */
let schemaReady: Promise<void> | null = null

function ensureSchema(env: Env): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS dialog_threads (
           chat_id    INTEGER NOT NULL,
           thread_id  INTEGER NOT NULL,
           dialog_id  TEXT    NOT NULL UNIQUE REFERENCES dialogs(id) ON DELETE CASCADE,
           created_at INTEGER NOT NULL,
           PRIMARY KEY (chat_id, thread_id)
         )`,
      ).run()
      await env.DB.prepare(
        'CREATE INDEX IF NOT EXISTS idx_dialog_threads_dialog ON dialog_threads(dialog_id)',
      ).run()
      // ALTER TABLE не поддерживает IF NOT EXISTS — проверяем колонку сами.
      const cols = await env.DB.prepare('PRAGMA table_info(messages)').all<{ name: string }>()
      if (!(cols.results ?? []).some((c) => c.name === 'sent_at')) {
        await env.DB.prepare('ALTER TABLE messages ADD COLUMN sent_at INTEGER').run()
      }
    })().catch((e) => {
      schemaReady = null
      throw e
    })
  }
  return schemaReady
}

export function newDialogId(): string {
  return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`
}

export function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return 'Диалог'
  return clean.length > 40 ? `${clean.slice(0, 40)}…` : clean
}

function emptyUsage() {
  return { prompt: 0, completion: 0, requests: 0, cached: 0 }
}

function emptyDialog(id: string, title: string): Dialog {
  const now = Date.now()
  return { id, title, system: null, messages: [], usage: emptyUsage(), createdAt: now, updatedAt: now }
}

const THINK_VALUES: ThinkLevel[] = ['off', 'low', 'medium', 'high']

/** Старые записи хранили boolean — приводим к уровням. */
export function normalizeThink(value: unknown): ThinkLevel {
  if (value === true) return 'medium'
  if (value === false || value == null) return 'off'
  return THINK_VALUES.includes(value as ThinkLevel) ? (value as ThinkLevel) : 'off'
}

export function defaultUser(env: Env): UserState {
  const providers = getProviders(env)
  const wanted = env.DEFAULT_PROVIDER || 'packet'
  const provider = providers[wanted] ? wanted : Object.keys(providers)[0]!
  const now = Date.now()
  return { provider, models: {}, current: null, thinking: 'off', big: false, web: true, dialogs: [], createdAt: now, updatedAt: now }
}

/* ------------------------------ строки D1 ------------------------------ */

interface UserRow {
  chat_id: number
  provider: string
  models_json: string
  current_dialog: string | null
  thinking: string
  max_out: number | null
  max_ctx: number | null
  big: number
  web: number
  think_budgets_json: string | null
  created_at: number
  updated_at: number
}

interface DialogRow {
  id: string
  thread_id: number | null
  title: string
  system: string | null
  recent_updates_json: string
  created_at: number
  updated_at: number
  usage_prompt: number | null
  usage_completion: number | null
  usage_requests: number | null
  usage_cached: number | null
  last_prompt: number | null
  last_completion: number | null
  last_cached: number | null
  last_at: number | null
}

interface MessageRow {
  id: number
  role: string
  content: string
  images_json: string | null
  ts: number
  sent_at: number | null
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function rowToUser(env: Env, row: UserRow, dialogs: DialogMeta[]): UserState {
  const base = defaultUser(env)
  return {
    ...base,
    provider: row.provider,
    models: { ...base.models, ...parseJson<Record<string, string>>(row.models_json, {}) },
    current: row.current_dialog,
    thinking: normalizeThink(row.thinking),
    maxOut: row.max_out ?? undefined,
    maxCtx: row.max_ctx ?? undefined,
    big: row.big === 1,
    web: row.web !== 0,
    thinkBudgets: parseJson<UserState['thinkBudgets']>(row.think_budgets_json, undefined),
    dialogs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToDialog(row: DialogRow, messages: ChatMsg[]): Dialog {
  return {
    id: row.id,
    title: row.title,
    threadId: row.thread_id ?? 0,
    system: row.system,
    messages,
    usage: {
      prompt: row.usage_prompt ?? 0,
      completion: row.usage_completion ?? 0,
      requests: row.usage_requests ?? 0,
      cached: row.usage_cached ?? 0,
    },
    lastUsage:
      row.last_at === null
        ? undefined
        : {
            prompt: row.last_prompt ?? 0,
            completion: row.last_completion ?? 0,
            at: row.last_at,
            ...(row.last_cached === null ? {} : { cached: row.last_cached }),
          },
    recentUpdateIds: parseJson<number[]>(row.recent_updates_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToMessage(row: MessageRow): ChatMsg {
  const images = parseJson<string[] | null>(row.images_json, null)
  return {
    id: row.id,
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: row.content,
    ts: row.ts,
    ...(row.sent_at ? { sentAt: row.sent_at } : {}),
    ...(images && images.length > 0 ? { images } : {}),
  }
}

/* ------------------------------ пользователь ------------------------------ */

export async function loadUser(env: Env, chatId: number): Promise<UserState> {
  await ensureSchema(env)
  const row = await env.DB.prepare('SELECT * FROM users WHERE chat_id = ?')
    .bind(chatId)
    .first<UserRow>()
  if (row) return rowToUser(env, row, await loadDialogMeta(env, chatId))

  // В D1 пользователя нет — возможно, он ещё в KV. Переносим один раз.
  await migrateChat(env, chatId)
  const migrated = await env.DB.prepare('SELECT * FROM users WHERE chat_id = ?')
    .bind(chatId)
    .first<UserRow>()
  if (migrated) return rowToUser(env, migrated, await loadDialogMeta(env, chatId))

  return defaultUser(env)
}

async function loadDialogMeta(env: Env, chatId: number): Promise<DialogMeta[]> {
  const res = await env.DB.prepare(
    `SELECT d.id, d.title, COALESCE(t.thread_id, 0) AS thread_id, d.created_at
       FROM dialogs d
       LEFT JOIN dialog_threads t ON t.dialog_id = d.id
      WHERE d.chat_id = ?
      ORDER BY d.created_at DESC`,
  )
    .bind(chatId)
    .all<{ id: string; title: string; thread_id: number; created_at: number }>()
  return (res.results ?? []).map((r) => ({
    id: r.id,
    title: r.title,
    threadId: r.thread_id ?? 0,
    createdAt: r.created_at,
  }))
}

function userUpsert(env: Env, chatId: number, user: UserState): D1PreparedStatement {
  const now = Date.now()
  return env.DB.prepare(
    `INSERT INTO users
      (chat_id, provider, models_json, current_dialog, thinking, max_out, max_ctx,
       big, web, think_budgets_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET
       provider = excluded.provider,
       models_json = excluded.models_json,
       current_dialog = excluded.current_dialog,
       thinking = excluded.thinking,
       max_out = excluded.max_out,
       max_ctx = excluded.max_ctx,
       big = excluded.big,
       web = excluded.web,
       think_budgets_json = excluded.think_budgets_json,
       updated_at = excluded.updated_at`,
  ).bind(
    chatId,
    user.provider,
    JSON.stringify(user.models ?? {}),
    user.current,
    normalizeThink(user.thinking),
    user.maxOut ?? null,
    user.maxCtx ?? null,
    user.big === true ? 1 : 0,
    user.web === false ? 0 : 1,
    user.thinkBudgets ? JSON.stringify(user.thinkBudgets) : null,
    user.createdAt || now,
    now,
  )
}

export async function saveUser(env: Env, chatId: number, user: UserState): Promise<void> {
  user.updatedAt = Date.now()
  await userUpsert(env, chatId, user).run()
}

/* ------------------------------ диалоги ------------------------------ */

const DIALOG_SELECT = `
  SELECT d.id, t.thread_id, d.title, d.system, d.recent_updates_json, d.created_at, d.updated_at,
         u.prompt AS usage_prompt, u.completion AS usage_completion,
         u.requests AS usage_requests, u.cached AS usage_cached,
         u.last_prompt, u.last_completion, u.last_cached, u.last_at
  FROM dialogs d
  LEFT JOIN dialog_threads t ON t.dialog_id = d.id
  LEFT JOIN usage u ON u.dialog_id = d.id
`

export async function loadDialog(env: Env, chatId: number, id: string): Promise<Dialog | null> {
  await ensureSchema(env)
  let row = await env.DB.prepare(`${DIALOG_SELECT} WHERE d.id = ? AND d.chat_id = ?`)
    .bind(id, chatId)
    .first<DialogRow>()

  if (!row) {
    // Диалога нет: возможно, чат ещё не мигрирован из KV.
    await migrateChat(env, chatId)
    row = await env.DB.prepare(`${DIALOG_SELECT} WHERE d.id = ? AND d.chat_id = ?`)
      .bind(id, chatId)
      .first<DialogRow>()
  }
  if (!row) return null

  const msgs = await env.DB.prepare(
    'SELECT id, role, content, images_json, ts, sent_at FROM messages WHERE dialog_id = ? ORDER BY ts, id',
  )
    .bind(id)
    .all<MessageRow>()

  return rowToDialog(row, (msgs.results ?? []).map(rowToMessage))
}

function dialogUpsert(env: Env, chatId: number, dialog: Dialog): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO dialogs
      (id, chat_id, title, system, archived, recent_updates_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       chat_id = excluded.chat_id,
       title = excluded.title,
       system = excluded.system,
       archived = excluded.archived,
       recent_updates_json = excluded.recent_updates_json,
       updated_at = excluded.updated_at`,
  ).bind(
    dialog.id,
    chatId,
    dialog.title,
    dialog.system,
    (dialog as Dialog & { archived?: boolean }).archived === true ? 1 : 0,
    JSON.stringify(dialog.recentUpdateIds ?? []),
    dialog.createdAt,
    dialog.updatedAt,
  )
}

function threadUpsert(env: Env, chatId: number, threadId: number, dialogId: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO dialog_threads (chat_id, thread_id, dialog_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(chat_id, thread_id) DO UPDATE SET dialog_id = excluded.dialog_id`,
  ).bind(chatId, threadId, dialogId, Date.now())
}

function usageUpsert(env: Env, dialog: Dialog): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO usage
      (dialog_id, prompt, completion, requests, cached,
       last_prompt, last_completion, last_cached, last_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(dialog_id) DO UPDATE SET
       prompt = MAX(usage.prompt, excluded.prompt),
       completion = MAX(usage.completion, excluded.completion),
       requests = MAX(usage.requests, excluded.requests),
       cached = usage.cached + CASE
         WHEN excluded.last_at IS NOT NULL AND excluded.last_at > COALESCE(usage.last_at, 0)
         THEN COALESCE(excluded.last_cached, 0) ELSE 0 END,
       last_prompt = CASE
         WHEN excluded.last_at IS NOT NULL AND excluded.last_at >= COALESCE(usage.last_at, 0)
         THEN excluded.last_prompt ELSE usage.last_prompt END,
       last_completion = CASE
         WHEN excluded.last_at IS NOT NULL AND excluded.last_at >= COALESCE(usage.last_at, 0)
         THEN excluded.last_completion ELSE usage.last_completion END,
       last_cached = CASE
         WHEN excluded.last_at IS NOT NULL AND excluded.last_at >= COALESCE(usage.last_at, 0)
         THEN excluded.last_cached ELSE usage.last_cached END,
       last_at = CASE
         WHEN excluded.last_at IS NOT NULL AND excluded.last_at >= COALESCE(usage.last_at, 0)
         THEN excluded.last_at ELSE usage.last_at END`,
  ).bind(
    dialog.id,
    dialog.usage?.prompt ?? 0,
    dialog.usage?.completion ?? 0,
    dialog.usage?.requests ?? 0,
    (dialog.usage?.cached ?? 0) + (dialog.lastUsage?.cached ?? 0),
    dialog.lastUsage?.prompt ?? null,
    dialog.lastUsage?.completion ?? null,
    dialog.lastUsage?.cached ?? null,
    dialog.lastUsage?.at ?? null,
  )
}

function messageInsert(env: Env, dialog: Dialog, msg: ChatMsg): D1PreparedStatement {
  return env.DB.prepare(
    'INSERT INTO messages (dialog_id, role, content, images_json, ts, sent_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(
    dialog.id,
    msg.role,
    msg.content,
    msg.images && msg.images.length > 0 ? JSON.stringify(msg.images) : null,
    msg.ts,
    msg.sentAt ?? null,
  )
}

export async function saveDialog(
  env: Env,
  chatId: number,
  dialog: Dialog,
): Promise<void> {
  dialog.updatedAt = Date.now()

  const newMessages = dialog.messages.filter((m) => typeof m.id !== 'number' || m.id <= 0)
  const keptIds = dialog.messages
    .map((m) => m.id)
    .filter((id): id is number => typeof id === 'number' && id > 0)

  const stmts: D1PreparedStatement[] = [
    dialogUpsert(env, chatId, dialog),
    usageUpsert(env, dialog),
  ]

  // Индексы вставок фиксированы: они идут сразу после двух upsert-ов.
  for (const msg of newMessages) stmts.push(messageInsert(env, dialog, msg))

  if (dialog.messages.length === 0) {
    stmts.push(env.DB.prepare('DELETE FROM messages WHERE dialog_id = ?').bind(dialog.id))
  } else if (keptIds.length > 0) {
    // trimByTokens отрезает только начало истории, поэтому удаляем id < минимального.
    const minKept = Math.min(...keptIds)
    stmts.push(
      env.DB.prepare('DELETE FROM messages WHERE dialog_id = ? AND id < ?').bind(dialog.id, minKept),
    )
  }

  const results = await env.DB.batch(stmts)

  for (let i = 0; i < newMessages.length; i++) {
    const id = Number(results[2 + i]?.meta?.last_row_id ?? 0)
    if (Number.isFinite(id) && id > 0) newMessages[i]!.id = id
  }
}

export async function createDialog(
  env: Env,
  chatId: number,
  title = 'Новый диалог',
  threadId = 0,
): Promise<Dialog> {
  const user = await loadUser(env, chatId)
  const dialog = emptyDialog(newDialogId(), title)
  dialog.threadId = threadId
  // В группе «текущий» не имеет смысла: диалог выбирается темой.
  if (threadId === 0) user.current = dialog.id
  user.updatedAt = Date.now()
  user.dialogs = [
    { id: dialog.id, title: dialog.title, threadId, createdAt: dialog.createdAt },
    ...user.dialogs.filter((d) => d.id !== dialog.id),
  ]

  await env.DB.batch([
    dialogUpsert(env, chatId, dialog),
    usageUpsert(env, dialog),
    userUpsert(env, chatId, user),
    ...(threadId > 0 ? [threadUpsert(env, chatId, threadId, dialog.id)] : []),
  ])
  return dialog
}

/**
 * Диалог для конкретной цели. В личке — текущий диалог (как раньше),
 * в форум-группе — диалог, привязанный к теме.
 */
export async function getDialogForTarget(
  env: Env,
  chatId: number,
  threadId = 0,
  title = 'Мой диалог',
): Promise<{ user: UserState; dialog: Dialog }> {
  const user = await loadUser(env, chatId)

  if (threadId > 0) {
    const existing = await env.DB.prepare(
      'SELECT dialog_id FROM dialog_threads WHERE chat_id = ? AND thread_id = ?',
    )
      .bind(chatId, threadId)
      .first<{ dialog_id: string }>()

    if (existing) {
      const dialog = await loadDialog(env, chatId, existing.dialog_id)
      if (dialog) return { user, dialog }
    }

    const dialog = emptyDialog(newDialogId(), title)
    dialog.threadId = threadId
    user.updatedAt = Date.now()
    user.dialogs = [
      { id: dialog.id, title: dialog.title, threadId, createdAt: dialog.createdAt },
      ...user.dialogs.filter((d) => d.id !== dialog.id),
    ]
    await env.DB.batch([
      dialogUpsert(env, chatId, dialog),
      usageUpsert(env, dialog),
      userUpsert(env, chatId, user),
      threadUpsert(env, chatId, threadId, dialog.id),
    ])
    return { user, dialog }
  }

  if (user.current) {
    const dialog = await loadDialog(env, chatId, user.current)
    if (dialog) return { user, dialog }
  }

  // current пуст или диалог удалён — создаём новый
  const dialog = emptyDialog(newDialogId(), title)
  dialog.threadId = 0
  user.current = dialog.id
  user.updatedAt = Date.now()
  user.dialogs = [
    { id: dialog.id, title: dialog.title, threadId: 0, createdAt: dialog.createdAt },
    ...user.dialogs.filter((d) => d.id !== dialog.id),
  ]
  await env.DB.batch([
    dialogUpsert(env, chatId, dialog),
    usageUpsert(env, dialog),
    userUpsert(env, chatId, user),
  ])
  return { user, dialog }
}

/**
 * Текущий диалог, с созданием первого при необходимости.
 * Возвращает и настройки пользователя — они общие для всех диалогов.
 */
export async function getCurrentDialog(env: Env, chatId: number): Promise<{ user: UserState; dialog: Dialog }> {
  return getDialogForTarget(env, chatId, 0)
}

export async function switchDialog(env: Env, chatId: number, id: string): Promise<Dialog | null> {
  const user = await loadUser(env, chatId)
  if (!user.dialogs.some((d) => d.id === id)) return null
  const dialog = await loadDialog(env, chatId, id)
  if (!dialog) return null
  user.current = id
  await saveUser(env, chatId, user)
  return dialog
}

export async function deleteDialog(env: Env, chatId: number, id: string): Promise<boolean> {
  const user = await loadUser(env, chatId)
  if (!user.dialogs.some((d) => d.id === id)) return false

  user.dialogs = user.dialogs.filter((d) => d.id !== id)
  if (user.current === id) user.current = user.dialogs[0]?.id ?? null
  user.updatedAt = Date.now()

  await env.DB.batch([
    env.DB.prepare('DELETE FROM messages WHERE dialog_id = ?').bind(id),
    env.DB.prepare('DELETE FROM usage WHERE dialog_id = ?').bind(id),
    env.DB.prepare('DELETE FROM dialog_threads WHERE dialog_id = ?').bind(id),
    env.DB.prepare('DELETE FROM dialogs WHERE id = ? AND chat_id = ?').bind(id, chatId),
    userUpsert(env, chatId, user),
  ])
  return true
}

export async function renameDialog(env: Env, chatId: number, id: string, title: string): Promise<boolean> {
  const clean = title.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Диалог'
  const res = await env.DB.prepare(
    'UPDATE dialogs SET title = ?, updated_at = ? WHERE id = ? AND chat_id = ?',
  )
    .bind(clean, Date.now(), id, chatId)
    .run()
  return (res.meta?.changes ?? 0) > 0
}

/** Список диалогов с актуальными updatedAt/размером — для меню. */
export async function listDialogs(
  env: Env,
  chatId: number,
  threadId?: number,
): Promise<{ user: UserState; items: Array<{ meta: DialogMeta; dialog: Dialog | null; current: boolean }> }> {
  const user = await loadUser(env, chatId)

  const dialogsRes = await env.DB.prepare(`${DIALOG_SELECT} WHERE d.chat_id = ? ORDER BY d.updated_at DESC`)
    .bind(chatId)
    .all<DialogRow>()
  const rows = dialogsRes.results ?? []

  const msgsRes = await env.DB.prepare(
    `SELECT m.dialog_id, m.id, m.role, m.content, m.images_json, m.ts, m.sent_at
     FROM messages m JOIN dialogs d ON d.id = m.dialog_id
     WHERE d.chat_id = ? ORDER BY m.dialog_id, m.ts, m.id`,
  )
    .bind(chatId)
    .all<MessageRow & { dialog_id: string }>()

  const byDialog = new Map<string, ChatMsg[]>()
  for (const m of msgsRes.results ?? []) {
    const list = byDialog.get(m.dialog_id) ?? []
    list.push(rowToMessage(m))
    byDialog.set(m.dialog_id, list)
  }

  const items = rows
    .map((row) => {
      const dialog = rowToDialog(row, byDialog.get(row.id) ?? [])
      const meta: DialogMeta = {
        id: row.id,
        title: row.title,
        threadId: row.thread_id ?? 0,
        createdAt: row.created_at,
      }
      const current = threadId !== undefined ? row.thread_id === threadId : row.id === user.current
      return { meta, dialog, current }
    })
    .sort((a, b) => b.dialog.updatedAt - a.dialog.updatedAt)

  return { user, items }
}

/* ------------------------------ ленивый перенос из KV ------------------------------ */

function kvDialog(chatId: number, id: string, raw: string): Dialog | null {
  try {
    const parsed = JSON.parse(raw) as Partial<Dialog> & { lastUpdateId?: number }
    return {
      id,
      title: parsed.title ?? 'Диалог',
      system: parsed.system ?? null,
      messages: Array.isArray(parsed.messages) ? (parsed.messages as ChatMsg[]) : [],
      usage: { ...emptyUsage(), ...(parsed.usage ?? {}) },
      lastUsage: parsed.lastUsage,
      recentUpdateIds: Array.isArray(parsed.recentUpdateIds)
        ? parsed.recentUpdateIds
        : parsed.lastUpdateId
          ? [parsed.lastUpdateId]
          : [],
      createdAt: parsed.createdAt ?? Date.now(),
      updatedAt: parsed.updatedAt ?? Date.now(),
    }
  } catch (e) {
    console.error('не удалось разобрать диалог из KV', chatId, id, e)
    return null
  }
}

function legacyDialog(env: Env, raw: string): { user: Partial<UserState>; dialog: Dialog } | null {
  try {
    const old = JSON.parse(raw) as {
      provider?: string
      models?: Record<string, string>
      model?: string | null
      system?: string | null
      messages?: ChatMsg[]
      usage?: Dialog['usage']
      lastUsage?: Dialog['lastUsage']
      lastUpdateId?: number
      createdAt?: number
      updatedAt?: number
    }

    const provider = old.provider && getProviders(env)[old.provider] ? old.provider : undefined
    const models = { ...(old.models ?? {}) }
    if (provider && old.model && !models[provider]) models[provider] = old.model

    const id = newDialogId()
    const firstUser = old.messages?.find((m) => m.role === 'user')
    const dialog: Dialog = {
      id,
      title: firstUser ? titleFrom(firstUser.content) : 'Мой диалог',
      system: old.system ?? null,
      messages: old.messages ?? [],
      usage: { ...emptyUsage(), ...(old.usage ?? {}) },
      lastUsage: old.lastUsage,
      recentUpdateIds: old.lastUpdateId ? [old.lastUpdateId] : [],
      createdAt: old.createdAt ?? Date.now(),
      updatedAt: old.updatedAt ?? Date.now(),
    }

    return {
      user: { provider, models, current: id, createdAt: old.createdAt, updatedAt: old.updatedAt },
      dialog,
    }
  } catch (e) {
    console.error('не удалось разобрать старый контекст из KV', e)
    return null
  }
}

/** Убираем совпадения (dialog_id, ts, role) — так импорт можно повторять. */
function dedupeMessages(messages: ChatMsg[]): ChatMsg[] {
  const seen = new Set<string>()
  const out: ChatMsg[] = []
  for (const msg of messages) {
    let ts = Number.isFinite(msg.ts) && msg.ts > 0 ? msg.ts : Date.now()
    while (seen.has(`${ts}:${msg.role}`)) ts++
    seen.add(`${ts}:${msg.role}`)
    out.push({ ...msg, ts })
  }
  return out
}

async function runChunks(env: Env, stmts: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += BATCH_CHUNK) {
    await env.DB.batch(stmts.slice(i, i + BATCH_CHUNK))
  }
}

/**
 * Переносит чат из KV в D1. Идемпотентна: INSERT OR IGNORE + отметка
 * в kv_migrations. Вызывается при первом обращении к чату.
 */
async function migrateChat(env: Env, chatId: number): Promise<boolean> {
  const marker = await env.DB.prepare('SELECT 1 AS ok FROM kv_migrations WHERE chat_id = ?')
    .bind(chatId)
    .first<{ ok: number }>()
  if (marker) return false

  const already = await env.DB.prepare('SELECT 1 AS ok FROM users WHERE chat_id = ?')
    .bind(chatId)
    .first<{ ok: number }>()
  if (already) {
    // Чат создан уже в D1 — KV-ключи к нему отношения не имеют.
    await env.DB.prepare(
      'INSERT OR REPLACE INTO kv_migrations (chat_id, migrated_at, dialogs, messages) VALUES (?, ?, 0, 0)',
    )
      .bind(chatId, Date.now())
      .run()
    return false
  }

  const rawUser = await env.STATE.get(kUser(chatId))
  const rawLegacy = rawUser ? null : await env.STATE.get(kLegacy(chatId))
  if (!rawUser && !rawLegacy) {
    // Новый чат: в KV ничего нет. Запоминаем, чтобы не ходить в KV снова.
    await env.DB.prepare(
      'INSERT OR IGNORE INTO kv_migrations (chat_id, migrated_at, dialogs, messages) VALUES (?, ?, 0, 0)',
    )
      .bind(chatId, Date.now())
      .run()
    return false
  }

  const user = defaultUser(env)
  const dialogs: Dialog[] = []
  let legacyPartial: Partial<UserState> | null = null

  if (rawLegacy) {
    const legacy = legacyDialog(env, rawLegacy)
    if (legacy) {
      legacyPartial = legacy.user
      dialogs.push(legacy.dialog)
    }
  } else if (rawUser) {
    try {
      const parsed = JSON.parse(rawUser) as Partial<UserState>
      if (parsed.provider && getProviders(env)[parsed.provider]) user.provider = parsed.provider
      user.models = { ...(parsed.models ?? {}) }
      user.current = parsed.current ?? null
      user.thinking = normalizeThink(parsed.thinking)
      user.maxOut = parsed.maxOut
      user.maxCtx = parsed.maxCtx
      user.big = parsed.big === true
      user.web = parsed.web !== false
      user.thinkBudgets = parsed.thinkBudgets
      user.createdAt = parsed.createdAt ?? user.createdAt
      user.updatedAt = parsed.updatedAt ?? user.updatedAt
    } catch (e) {
      console.error('не удалось разобрать user из KV', chatId, e)
    }

    let cursor: string | undefined
    do {
      const page = await env.STATE.list({ prefix: `dlg:${chatId}:`, cursor })
      for (const key of page.keys) {
        const raw = await env.STATE.get(key.name)
        if (!raw) continue
        const id = key.name.slice(`dlg:${chatId}:`.length)
        const dialog = kvDialog(chatId, id, raw)
        if (dialog) dialogs.push(dialog)
      }
      cursor = page.list_complete ? undefined : page.cursor
    } while (cursor)
  }

  if (legacyPartial) {
    if (legacyPartial.provider) user.provider = legacyPartial.provider
    if (legacyPartial.models) user.models = { ...legacyPartial.models }
    user.current = legacyPartial.current ?? user.current
    if (legacyPartial.createdAt) user.createdAt = legacyPartial.createdAt
    if (legacyPartial.updatedAt) user.updatedAt = legacyPartial.updatedAt
  }

  const dialogStmts: D1PreparedStatement[] = []
  const messageStmts: D1PreparedStatement[] = []
  let messageCount = 0

  for (const dialog of dialogs) {
    const now = Date.now()
    dialogStmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO dialogs
          (id, chat_id, title, system, archived, recent_updates_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      ).bind(
        dialog.id,
        chatId,
        dialog.title,
        dialog.system,
        JSON.stringify(dialog.recentUpdateIds ?? []),
        dialog.createdAt || now,
        dialog.updatedAt || now,
      ),
    )
    dialogStmts.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO usage
          (dialog_id, prompt, completion, requests, cached,
           last_prompt, last_completion, last_cached, last_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        dialog.id,
        dialog.usage?.prompt ?? 0,
        dialog.usage?.completion ?? 0,
        dialog.usage?.requests ?? 0,
        (dialog.usage?.cached ?? 0) + (dialog.lastUsage?.cached ?? 0),
        dialog.lastUsage?.prompt ?? null,
        dialog.lastUsage?.completion ?? null,
        dialog.lastUsage?.cached ?? null,
        dialog.lastUsage?.at ?? null,
      ),
    )
    for (const msg of dedupeMessages(dialog.messages ?? [])) {
      messageStmts.push(
        env.DB.prepare(
          'INSERT OR IGNORE INTO messages (dialog_id, role, content, images_json, ts, sent_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).bind(
          dialog.id,
          msg.role,
          msg.content,
          msg.images && msg.images.length > 0 ? JSON.stringify(msg.images) : null,
          msg.ts,
          msg.sentAt ?? null,
        ),
      )
      messageCount++
    }
  }

  // Сначала диалоги/сообщения, потом пользователь: пока строки users нет,
  // параллельный запрос тоже пойдёт в KV (импорт идемпотентен).
  await runChunks(env, dialogStmts)
  await runChunks(env, messageStmts)
  await userUpsert(env, chatId, user).run()
  await env.DB.prepare(
    'INSERT OR REPLACE INTO kv_migrations (chat_id, migrated_at, dialogs, messages) VALUES (?, ?, ?, ?)',
  )
    .bind(chatId, Date.now(), dialogs.length, messageCount)
    .run()

  console.log('KV → D1: чат перенесён', chatId, { dialogs: dialogs.length, messages: messageCount })
  return true
}

/* ------------------------------ доступ пользователей ------------------------------ */

export type StoredAccessStatus = 'pending' | 'approved' | 'rejected'

export interface StoredAccess {
  userId: number
  status: StoredAccessStatus
  at: number
  username?: string
  firstName?: string
  chatId?: number
}

const ACCESS_PENDING_TTL = 60 * 60 * 24 * 7
const ACCESS_REJECTED_TTL = 60 * 60 * 24 * 30

interface AccessRow {
  user_id: number
  status: string
  at: number
  username: string | null
  first_name: string | null
  chat_id: number | null
}

function accessTtl(status: string): number {
  if (status === 'pending') return ACCESS_PENDING_TTL
  if (status === 'rejected') return ACCESS_REJECTED_TTL
  return 0
}

function rowToAccess(row: AccessRow): StoredAccess {
  return {
    userId: row.user_id,
    status: row.status as StoredAccessStatus,
    at: row.at,
    ...(row.username === null ? {} : { username: row.username }),
    ...(row.first_name === null ? {} : { firstName: row.first_name }),
    ...(row.chat_id === null ? {} : { chatId: row.chat_id }),
  }
}

export async function loadAccess(env: Env, userId: number): Promise<StoredAccess | null> {
  const row = await env.DB.prepare(
    'SELECT user_id, status, at, username, first_name, chat_id FROM access WHERE user_id = ?',
  )
    .bind(userId)
    .first<AccessRow>()
  if (!row) return null

  const ttl = accessTtl(row.status)
  if (ttl > 0 && Date.now() - row.at > ttl * 1000) {
    await env.DB.prepare('DELETE FROM access WHERE user_id = ?').bind(userId).run()
    return null
  }
  return rowToAccess(row)
}

export async function saveAccess(env: Env, entry: StoredAccess): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO access (user_id, status, at, username, first_name, chat_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       status = excluded.status,
       at = excluded.at,
       username = excluded.username,
       first_name = excluded.first_name,
       chat_id = excluded.chat_id`,
  )
    .bind(
      entry.userId,
      entry.status,
      entry.at,
      entry.username ?? null,
      entry.firstName ?? null,
      entry.chatId ?? null,
    )
    .run()
}

export async function deleteAccess(env: Env, userId: number): Promise<void> {
  await env.DB.prepare('DELETE FROM access WHERE user_id = ?').bind(userId).run()
}

export async function listAllAccess(env: Env): Promise<StoredAccess[]> {
  const res = await env.DB.prepare(
    'SELECT user_id, status, at, username, first_name, chat_id FROM access ORDER BY at DESC',
  ).all<AccessRow>()
  const now = Date.now()
  return (res.results ?? [])
    .filter((row) => {
      const ttl = accessTtl(row.status)
      return ttl === 0 || now - row.at <= ttl * 1000
    })
    .map(rowToAccess)
}

/* ------------------------------ ключи провайдеров ------------------------------ */

function masterKey(env: Env): string {
  return env.MASTER_KEY || `derived:${env.TELEGRAM_BOT_TOKEN}`
}

async function decryptKey(env: Env, raw: string): Promise<string | null> {
  try {
    const sealed = JSON.parse(raw) as { iv: string; ct: string }
    return await open(masterKey(env), sealed)
  } catch (e) {
    console.error('не удалось расшифровать ключ провайдера', e)
    return null
  }
}

/** Ключ из D1 (зашифрован) → старый KV → секреты воркера. */
export async function resolveApiKey(env: Env, provider: string): Promise<string | null> {
  const def = getProviders(env)[provider]
  if (!def) return null

  const row = await env.DB.prepare('SELECT sealed_json FROM api_keys WHERE provider = ?')
    .bind(provider)
    .first<{ sealed_json: string }>()
  if (row) {
    const value = await decryptKey(env, row.sealed_json)
    if (value) return value
  } else {
    const legacy = await env.STATE.get(kKey(provider))
    if (legacy) {
      const value = await decryptKey(env, legacy)
      if (value) {
        // переносим на первый же доступ и убираем старый ключ
        await env.DB.prepare(
          'INSERT OR REPLACE INTO api_keys (provider, sealed_json, updated_at) VALUES (?, ?, ?)',
        )
          .bind(provider, legacy, Date.now())
          .run()
        await env.STATE.delete(kKey(provider))
        return value
      }
    }
  }

  return env[def.keyEnv] || null
}

export async function hasStoredApiKey(env: Env, provider: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT 1 AS ok FROM api_keys WHERE provider = ?')
    .bind(provider)
    .first<{ ok: number }>()
  if (row) return true
  return (await env.STATE.get(kKey(provider))) !== null
}

export async function saveApiKey(env: Env, provider: string, key: string): Promise<void> {
  const sealed = await seal(masterKey(env), key)
  await env.DB.prepare(
    `INSERT INTO api_keys (provider, sealed_json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET
       sealed_json = excluded.sealed_json,
       updated_at = excluded.updated_at`,
  )
    .bind(provider, JSON.stringify(sealed), Date.now())
    .run()
  await env.STATE.delete(kKey(provider))
}

export async function deleteApiKey(env: Env, provider: string): Promise<void> {
  await env.DB.prepare('DELETE FROM api_keys WHERE provider = ?').bind(provider).run()
  await env.STATE.delete(kKey(provider))
}

/** Маска для показа: sk-…a1b2 */
export function maskKey(key: string): string {
  if (key.length <= 8) return '••••'
  return `${key.slice(0, 3)}…${key.slice(-4)}`
}

/* ------------------------------ кэш списка моделей (KV) ------------------------------ */

export interface ModelCache {
  ids: string[]
  /** model id → поддерживает ли function calling (из метаданных /v1/models) */
  tools: Record<string, boolean>
  /** model id → принимает ли изображения */
  vision: Record<string, boolean>
}

export async function getModelCacheFull(env: Env, provider: string): Promise<ModelCache | null> {
  const raw = await env.STATE.get(kModels(provider))
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as {
      ids?: string[]
      tools?: Record<string, boolean>
      vision?: Record<string, boolean>
    }
    if (!Array.isArray(parsed.ids)) return null
    return { ids: parsed.ids, tools: parsed.tools ?? {}, vision: parsed.vision ?? {} }
  } catch {
    return null
  }
}

export async function getModelCache(env: Env, provider: string): Promise<string[] | null> {
  return (await getModelCacheFull(env, provider))?.ids ?? null
}

export async function saveModelCache(
  env: Env,
  provider: string,
  ids: string[],
  tools: Record<string, boolean> = {},
  vision: Record<string, boolean> = {},
): Promise<void> {
  await env.STATE.put(kModels(provider), JSON.stringify({ ids, tools, vision, at: Date.now() }), {
    expirationTtl: MODELS_TTL,
  })
}

/** Ручное переопределение: провайдер мог не сообщить о vision. */
export async function setVisionOverride(
  env: Env,
  provider: string,
  model: string,
  value: boolean | null,
): Promise<void> {
  if (value === null) {
    await env.DB.prepare('DELETE FROM vision_overrides WHERE provider = ? AND model = ?')
      .bind(provider, model)
      .run()
  } else {
    await env.DB.prepare(
      `INSERT INTO vision_overrides (provider, model, value) VALUES (?, ?, ?)
       ON CONFLICT(provider, model) DO UPDATE SET value = excluded.value`,
    )
      .bind(provider, model, value ? 1 : 0)
      .run()
  }
  await env.STATE.delete(kVisionOverride(provider, model))
}

export async function getVisionOverride(
  env: Env,
  provider: string,
  model: string,
): Promise<boolean | null> {
  const row = await env.DB.prepare('SELECT value FROM vision_overrides WHERE provider = ? AND model = ?')
    .bind(provider, model)
    .first<{ value: number }>()
  if (row) return row.value === 1

  const legacy = await env.STATE.get(kVisionOverride(provider, model))
  if (legacy === null) return null
  const value = legacy === '1'
  await env.DB.prepare(
    'INSERT OR REPLACE INTO vision_overrides (provider, model, value) VALUES (?, ?, ?)',
  )
    .bind(provider, model, value ? 1 : 0)
    .run()
  await env.STATE.delete(kVisionOverride(provider, model))
  return value
}

/** Умеет ли модель смотреть на картинки. Неизвестно → false (безопаснее). */
export async function modelSupportsVision(env: Env, provider: string, model: string): Promise<boolean> {
  const override = await getVisionOverride(env, provider, model)
  if (override !== null) return override

  const cache = await getModelCacheFull(env, provider)
  const known = cache?.vision[model]
  if (typeof known === 'boolean') return known
  return visionByName(model) === true
}

/** Модели провайдера, которые умеют картинки — для подсказки пользователю. */
export async function visionModels(env: Env, provider: string): Promise<string[]> {
  const cache = await getModelCacheFull(env, provider)
  if (!cache) return []
  return cache.ids.filter(
    (id) => isChatModel(id) && (cache.vision[id] === true || visionByName(id) === true),
  )
}

/* ------------------------------ картинки (KV) ------------------------------ */

/*
 * R2 на аккаунте недоступен без платёжного метода, поэтому картинки
 * остаются в KV: TTL 7 дней, значение — data URL (до ~25 МБ).
 * Если R2 появится, менять нужно только эти три функции.
 */

export async function saveImage(env: Env, chatId: number, dataUrl: string): Promise<string> {
  const id = `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
  await env.STATE.put(kImage(chatId, id), dataUrl, { expirationTtl: IMG_TTL })
  return id
}

export async function loadImage(env: Env, chatId: number, id: string): Promise<string | null> {
  return env.STATE.get(kImage(chatId, id))
}

export async function deleteImage(env: Env, chatId: number, id: string): Promise<void> {
  await env.STATE.delete(kImage(chatId, id))
}

/** Неизвестно — считаем, что поддерживает: иначе молча отключим навыки. */
export async function modelSupportsTools(env: Env, provider: string, model: string): Promise<boolean> {
  const cache = await getModelCacheFull(env, provider)
  const flag = cache?.tools[model]
  return flag === undefined ? true : flag
}
