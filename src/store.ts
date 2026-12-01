import type { Dialog, DialogMeta, Env, ThinkLevel, UserState } from './types'
import { getProviders, isChatModel, visionByName } from './providers'
import { open, seal } from './crypto'

const DIALOG_TTL = 60 * 60 * 24 * 30 // месяц простоя — диалог забыт
const USER_TTL = 60 * 60 * 24 * 90
const MODELS_TTL = 60 * 60 * 24

const kUser = (chatId: number | string) => `user:${chatId}`
const kDialog = (chatId: number | string, id: string) => `dlg:${chatId}:${id}`
/** Старая схема «один контекст на чат» — читаем только для миграции */
const kLegacy = (chatId: number | string) => `chat:${chatId}`
const kKey = (provider: string) => `key:${provider}`
const kModels = (provider: string) => `models:${provider}`

export function newDialogId(): string {
  return `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`
}

export function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return 'Диалог'
  return clean.length > 40 ? `${clean.slice(0, 40)}…` : clean
}

function emptyUsage() {
  return { prompt: 0, completion: 0, requests: 0 }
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

/* ------------------------------ пользователь ------------------------------ */

export async function loadUser(env: Env, chatId: number): Promise<UserState> {
  const raw = await env.STATE.get(kUser(chatId))
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<UserState>
      const base = defaultUser(env)
      return {
        ...base,
        ...parsed,
        models: { ...base.models, ...(parsed.models ?? {}) },
        dialogs: Array.isArray(parsed.dialogs) ? parsed.dialogs : [],
        // миграция: раньше здесь лежал boolean (true/false)
        thinking: normalizeThink(parsed.thinking),
      }
    } catch {
      return defaultUser(env)
    }
  }
  return migrateLegacy(env, chatId)
}

/**
 * Миграция со схемы «один чат = один контекст» (ключ chat:<id>) на диалоги.
 * Выполняется один раз: переносим историю в первый диалог.
 */
async function migrateLegacy(env: Env, chatId: number): Promise<UserState> {
  const legacy = await env.STATE.get(kLegacy(chatId))
  const user = defaultUser(env)
  if (!legacy) return user

  try {
    const old = JSON.parse(legacy) as {
      provider?: string
      models?: Record<string, string>
      model?: string | null
      system?: string | null
      messages?: Dialog['messages']
      usage?: Dialog['usage']
      lastUsage?: Dialog['lastUsage']
      lastUpdateId?: number
      recentUpdateIds?: number[]
      createdAt?: number
      updatedAt?: number
    }

    if (old.provider && getProviders(env)[old.provider]) user.provider = old.provider
    user.models = { ...(old.models ?? {}) }
    if (old.model && !user.models[user.provider]) user.models[user.provider] = old.model
    // lastUpdateId теперь живёт в диалоге

    const id = newDialogId()
    const firstUser = old.messages?.find((m) => m.role === 'user')
    const dialog: Dialog = {
      id,
      title: firstUser ? titleFrom(firstUser.content) : 'Мой диалог',
      system: old.system ?? null,
      messages: old.messages ?? [],
      usage: old.usage ?? emptyUsage(),
      lastUsage: old.lastUsage,
      recentUpdateIds: old.lastUpdateId ? [old.lastUpdateId] : [],
      createdAt: old.createdAt ?? Date.now(),
      updatedAt: old.updatedAt ?? Date.now(),
    }

    user.current = id
    user.dialogs = [{ id, title: dialog.title, createdAt: dialog.createdAt }]
    await saveDialog(env, chatId, dialog)
    await saveUser(env, chatId, user)
    await env.STATE.delete(kLegacy(chatId))
    return user
  } catch (e) {
    console.error('миграция старого контекста не удалась', e)
    return user
  }
}

export async function saveUser(env: Env, chatId: number, user: UserState): Promise<void> {
  user.updatedAt = Date.now()
  await env.STATE.put(kUser(chatId), JSON.stringify(user), { expirationTtl: USER_TTL })
}

/* ------------------------------ диалоги ------------------------------ */

export async function loadDialog(env: Env, chatId: number, id: string): Promise<Dialog | null> {
  const raw = await env.STATE.get(kDialog(chatId, id))
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<Dialog> & { lastUpdateId?: number }
    return {
      id,
      title: parsed.title ?? 'Диалог',
      system: parsed.system ?? null,
      messages: parsed.messages ?? [],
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
  } catch {
    return null
  }
}

export async function saveDialog(env: Env, chatId: number, dialog: Dialog): Promise<void> {
  dialog.updatedAt = Date.now()
  await env.STATE.put(kDialog(chatId, dialog.id), JSON.stringify(dialog), {
    expirationTtl: DIALOG_TTL,
  })
}

export async function createDialog(env: Env, chatId: number, title = 'Новый диалог'): Promise<Dialog> {
  const user = await loadUser(env, chatId)
  const dialog = emptyDialog(newDialogId(), title)

  await saveDialog(env, chatId, dialog)
  user.dialogs = [{ id: dialog.id, title: dialog.title, createdAt: dialog.createdAt }, ...user.dialogs]
  user.current = dialog.id
  await saveUser(env, chatId, user)
  return dialog
}

/**
 * Текущий диалог, с созданием первого при необходимости.
 * Возвращает и настройки пользователя — они общие для всех диалогов.
 */
export async function getCurrentDialog(env: Env, chatId: number): Promise<{ user: UserState; dialog: Dialog }> {
  const user = await loadUser(env, chatId)

  if (user.current) {
    const dialog = await loadDialog(env, chatId, user.current)
    if (dialog) return { user, dialog }
  }

  // current пуст или диалог истёк по TTL — создаём новый
  const dialog = emptyDialog(newDialogId(), 'Мой диалог')
  await saveDialog(env, chatId, dialog)
  user.current = dialog.id
  user.dialogs = [
    { id: dialog.id, title: dialog.title, createdAt: dialog.createdAt },
    ...user.dialogs.filter((d) => d.id !== dialog.id),
  ]
  await saveUser(env, chatId, user)
  return { user, dialog }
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

  await env.STATE.delete(kDialog(chatId, id))
  user.dialogs = user.dialogs.filter((d) => d.id !== id)
  if (user.current === id) user.current = user.dialogs[0]?.id ?? null
  await saveUser(env, chatId, user)
  return true
}

export async function renameDialog(env: Env, chatId: number, id: string, title: string): Promise<boolean> {
  const dialog = await loadDialog(env, chatId, id)
  if (!dialog) return false
  const user = await loadUser(env, chatId)
  if (!user.dialogs.some((d) => d.id === id)) return false

  const clean = title.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Диалог'
  dialog.title = clean
  await saveDialog(env, chatId, dialog)
  user.dialogs = user.dialogs.map((d) => (d.id === id ? { ...d, title: clean } : d))
  await saveUser(env, chatId, user)
  return true
}

/** Список диалогов с актуальными updatedAt/размером — для меню. */
export async function listDialogs(
  env: Env,
  chatId: number,
): Promise<{ user: UserState; items: Array<{ meta: DialogMeta; dialog: Dialog | null; current: boolean }> }> {
  const user = await loadUser(env, chatId)
  const items = await Promise.all(
    user.dialogs.map(async (meta) => ({
      meta,
      dialog: await loadDialog(env, chatId, meta.id),
      current: meta.id === user.current,
    })),
  )
  items.sort((a, b) => (b.dialog?.updatedAt ?? b.meta.createdAt) - (a.dialog?.updatedAt ?? a.meta.createdAt))
  return { user, items }
}

/* ---------- ключи провайдеров ---------- */

function masterKey(env: Env): string {
  return env.MASTER_KEY || `derived:${env.TELEGRAM_BOT_TOKEN}`
}

/** Ключ из KV (зашифрован) → иначе из секретов воркера. */
export async function resolveApiKey(env: Env, provider: string): Promise<string | null> {
  const def = getProviders(env)[provider]
  if (!def) return null

  const raw = await env.STATE.get(kKey(provider))
  if (raw) {
    try {
      const sealed = JSON.parse(raw) as { iv: string; ct: string }
      const value = await open(masterKey(env), sealed)
      if (value) return value
    } catch (e) {
      console.error(`не удалось расшифровать ключ ${provider}`, e)
    }
  }

  return env[def.keyEnv] || null
}

export async function saveApiKey(env: Env, provider: string, key: string): Promise<void> {
  const sealed = await seal(masterKey(env), key)
  await env.STATE.put(kKey(provider), JSON.stringify(sealed))
}

export async function deleteApiKey(env: Env, provider: string): Promise<void> {
  await env.STATE.delete(kKey(provider))
}

/** Маска для показа: sk-…a1b2 */
export function maskKey(key: string): string {
  if (key.length <= 8) return '••••'
  return `${key.slice(0, 3)}…${key.slice(-4)}`
}

/* ---------- кэш списка моделей ---------- */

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

const kVisionOverride = (provider: string, model: string) => `vision:${provider}:${model}`

/** Ручное переопределение: провайдер мог не сообщить о vision. */
export async function setVisionOverride(
  env: Env,
  provider: string,
  model: string,
  value: boolean | null,
): Promise<void> {
  const key = kVisionOverride(provider, model)
  if (value === null) await env.STATE.delete(key)
  else await env.STATE.put(key, value ? '1' : '0')
}

export async function getVisionOverride(
  env: Env,
  provider: string,
  model: string,
): Promise<boolean | null> {
  const raw = await env.STATE.get(kVisionOverride(provider, model))
  if (raw === null) return null
  return raw === '1'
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

/* ---------- картинки из сообщений ---------- */

const IMG_TTL = 60 * 60 * 24 * 7
const kImage = (chatId: number | string, id: string) => `img:${chatId}:${id}`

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
