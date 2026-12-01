import type { Env, TgMessage } from './types'
import { deleteMessage, editMessage, sendMessage } from './tg'
import { getProviders, isFreeModel } from './providers'
import { fetchModels, humanizeLlmError } from './llm'
import { isChatModel, visionByName } from './providers'
import { adminId, approveUser, isAdmin, listAccess, removeUser, rejectUser } from './access'
import {
  resolveLimits,
  formatNumber,
  DEFAULT_MAX_OUT,
  ADMIN_MAX_OUT,
  DEFAULT_MAX_CTX,
  ADMIN_DEFAULT_MAX_CTX,
  ADMIN_MAX_CTX,
  REASONING_BUDGET_MAX,
} from './limits'
import {
  THINK_LEVELS,
  BUDGETS,
  effectiveBudget,
  reasoningKnob,
  thinkLabel,
  type ThinkLevel,
} from './reasoning'
import {
  createDialog,
  deleteApiKey,
  deleteDialog,
  getCurrentDialog,
  getModelCache,
  getModelCacheFull,
  listDialogs,
  loadDialog,
  loadUser,
  modelSupportsVision,
  getVisionOverride,
  setVisionOverride,
  visionModels,
  maskKey,
  renameDialog,
  resolveApiKey,
  saveApiKey,
  saveDialog,
  saveModelCache,
  saveUser,
  switchDialog,
  titleFrom,
} from './store'

export const BOT_COMMANDS = [
  { command: 'model', description: 'Выбрать модель' },
  { command: 'provider', description: 'Сменить провайдера' },
  { command: 'new', description: 'Новый диалог' },
  { command: 'chats', description: 'Мои диалоги: переключиться' },
  { command: 'switch', description: 'Перейти к диалогу по номеру' },
  { command: 'rename', description: 'Переименовать диалог' },
  { command: 'clear', description: 'Очистить текущий диалог' },
  { command: 'delete', description: 'Удалить текущий диалог' },
  { command: 'system', description: 'Системный промпт' },
  { command: 'context', description: 'Что в контексте' },
  { command: 'key', description: 'API-ключ провайдера' },
  { command: 'ping', description: 'Проверить связь с провайдером' },
  { command: 'status', description: 'Текущие настройки' },
  { command: 'think', description: 'Размышления: off/low/medium/high' },
  { command: 'thinkbudget', description: 'Токены на размышления по уровням (админ)' },
  { command: 'vision', description: 'Может ли модель смотреть картинки' },
  { command: 'web', description: 'Поиск и сайты: on/off' },
  { command: 'maxout', description: 'Потолок токенов в ответе' },
  { command: 'maxctx', description: 'Сколько истории уходит в модель' },
  { command: 'big', description: 'Разрешить большие ответы (админ)' },
  { command: 'users', description: 'Пользователи с доступом (админ)' },
  { command: 'pending', description: 'Заявки на доступ (админ)' },
  { command: 'add', description: 'Выдать доступ по ID (админ)' },
  { command: 'remove', description: 'Отозвать доступ по ID (админ)' },
  { command: 'help', description: 'Справка' },
] as const

export const ADMIN_ONLY_COMMANDS = new Set(['users', 'pending', 'add', 'remove', 'big'])

const PAGE = 6

export interface CommandContext {
  env: Env
  msg: TgMessage
  chatId: number
  userId: number
}

export async function handleCommand(ctx: CommandContext, command: string, args: string): Promise<boolean> {
  switch (command) {
    case 'start':
    case 'help':
      await sendMessage(ctx.env, ctx.chatId, await helpText(ctx))
      return true

    case 'new': {
      const title = args.trim() ? titleFrom(args) : 'Новый диалог'
      const dialog = await createDialog(ctx.env, ctx.chatId, title)
      await sendMessage(
        ctx.env,
        ctx.chatId,
        `🆕 Новый диалог: «${dialog.title}».\nМодель и системный промпт начинаются с чистого листа.\n\nВсе диалоги: /chats`,
      )
      return true
    }

    case 'chats':
      await showChats(ctx.env, ctx.chatId)
      return true

    case 'delete':
      await handleDelete(ctx, args)
      return true

    case 'switch': {
      const arg = args.trim()
      if (!arg) {
        await showChats(ctx.env, ctx.chatId)
        return true
      }
      await switchByArg(ctx, arg)
      return true
    }

    case 'rename': {
      const title = args.trim()
      if (!title) {
        await sendMessage(ctx.env, ctx.chatId, 'Использование: /rename <новое название>')
        return true
      }
      const { dialog } = await getCurrentDialog(ctx.env, ctx.chatId)
      const ok = await renameDialog(ctx.env, ctx.chatId, dialog.id, title)
      await sendMessage(ctx.env, ctx.chatId, ok ? `✏️ Диалог теперь называется «${titleFrom(title)}».` : 'Не удалось переименовать.')
      return true
    }

    case 'clear':
    case 'reset': {
      const { dialog } = await getCurrentDialog(ctx.env, ctx.chatId)
      dialog.messages = []
      await saveDialog(ctx.env, ctx.chatId, dialog)
      await sendMessage(ctx.env, ctx.chatId, `🧹 Диалог «${dialog.title}» очищен. Модель и системный промпт остались.`)
      return true
    }

    case 'model':
      await showModels(ctx.env, ctx.chatId, await providerOf(ctx), 0, args.trim() || undefined)
      return true

    case 'provider':
      await showProviders(ctx)
      return true

    case 'system':
      await handleSystem(ctx, args)
      return true

    case 'context':
      await handleContext(ctx)
      return true

    case 'key':
      await handleKey(ctx, args)
      return true

    case 'ping':
      await handlePing(ctx, args)
      return true

    case 'status':
      await handleStatus(ctx)
      return true

    case 'think':
      await handleThink(ctx, args)
      return true

    case 'thinkbudget':
      await handleThinkBudget(ctx, args)
      return true

    case 'vision':
      await handleVision(ctx, args)
      return true

    case 'web':
      await handleWeb(ctx, args)
      return true

    case 'maxout':
      await handleLimitCommand(ctx, 'maxout', args)
      return true

    case 'maxctx':
      await handleLimitCommand(ctx, 'maxctx', args)
      return true

    case 'big':
      await handleBig(ctx, args)
      return true

    case 'whoami':
      await sendMessage(ctx.env, ctx.chatId, `user_id: \`${ctx.userId}\`\nchat_id: \`${ctx.chatId}\``)
      return true

    case 'users':
    case 'pending':
    case 'add':
    case 'remove':
      await handleAdminCommand(ctx, command, args)
      return true

    default:
      await sendMessage(ctx.env, ctx.chatId, 'Не знаю такую команду. /help')
      return true
  }
}

/* ------------------------------ админ ------------------------------ */

async function handleAdminCommand(ctx: CommandContext, command: string, args: string): Promise<void> {
  if (!isAdmin(ctx.env, ctx.userId)) {
    await sendMessage(ctx.env, ctx.chatId, '🔒 Команда только для администратора бота.')
    return
  }

  const arg = args.trim()

  if (command === 'users') {
    const list = await listAccess(ctx.env, 'approved')
    if (list.length === 0) {
      await sendMessage(ctx.env, ctx.chatId, 'Пока никого, кроме вас. /pending — заявки.')
      return
    }
    const lines = list.map(
      (e, i) => `${i + 1}. ${e.username ? `@${e.username}` : e.firstName ?? '—'} · id ${e.userId}`,
    )
    await sendMessage(ctx.env, ctx.chatId, `👥 Доступ имеют ${list.length}:\n\n${lines.join('\n')}`)
    return
  }

  if (command === 'pending') {
    const list = await listAccess(ctx.env, 'pending')
    if (list.length === 0) {
      await sendMessage(ctx.env, ctx.chatId, 'Новых заявок нет.')
      return
    }
    for (const e of list.slice(0, 10)) {
      const who = e.username ? `@${e.username}` : e.firstName ?? '—'
      await sendMessage(
        ctx.env,
        ctx.chatId,
        `🕓 ${who} · id ${e.userId} · ${new Date(e.at).toISOString()}`,
        {
          keyboard: {
            inline_keyboard: [
              [
                { text: '✅ Разрешить', callback_data: `ap:${e.userId}` },
                { text: '❌ Отклонить', callback_data: `rj:${e.userId}` },
              ],
            ],
          },
        },
      )
    }
    if (list.length > 10) await sendMessage(ctx.env, ctx.chatId, `…и ещё ${list.length - 10}.`)
    return
  }

  if (command === 'add') {
    const id = Number(arg.replace(/\D/g, ''))
    if (!Number.isFinite(id) || id <= 0) {
      await sendMessage(ctx.env, ctx.chatId, 'Использование: /add <telegram user id>')
      return
    }
    await approveUser(ctx.env, id)
    await sendMessage(ctx.env, ctx.chatId, `✅ Доступ открыт для id ${id}.`)
    return
  }

  if (command === 'remove') {
    const id = Number(arg.replace(/\D/g, ''))
    if (!Number.isFinite(id) || id <= 0) {
      await sendMessage(ctx.env, ctx.chatId, 'Использование: /remove <telegram user id>')
      return
    }
    if (adminId(ctx.env) === id) {
      await sendMessage(ctx.env, ctx.chatId, 'Нельзя отозвать доступ у самого админа.')
      return
    }
    await removeUser(ctx.env, id)
    await sendMessage(ctx.env, ctx.chatId, `🚫 Доступ отозван у id ${id}.`)
    return
  }
}

/* ------------------------------ диалоги ------------------------------ */

function shortId(id: string): string {
  return id.replace(/^d/, '').slice(0, 6)
}

function ago(ts: number): string {
  const diff = Date.now() - ts
  const min = Math.floor(diff / 60000)
  if (min < 1) return 'только что'
  if (min < 60) return `${min} мин назад`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} ч назад`
  const d = Math.floor(h / 24)
  return d === 1 ? 'вчера' : `${d} дн назад`
}

export async function showChats(env: Env, chatId: number, editTo?: number): Promise<void> {
  const { items } = await listDialogs(env, chatId)

  if (items.length === 0) {
    await sendMessage(env, chatId, 'Диалогов пока нет. Напишите сообщение или /new.', {
      keyboard: { inline_keyboard: [[{ text: '🆕 Новый диалог', callback_data: 'dg:new' }]] },
    })
    return
  }

  const title = (it: { meta: { title: string }; dialog: { title: string } | null }) =>
    it.dialog?.title ?? it.meta.title

  const lines = items.slice(0, 10).map((it, i) => {
    const count = it.dialog?.messages.length ?? 0
    const updated = it.dialog?.updatedAt ?? it.meta.createdAt
    return `${it.current ? '▶️' : `${i + 1}.`} «${title(it)}» · ${count} сообщ. · ${ago(updated)}`
  })

  const rows = items.slice(0, 10).map((it, i) => [
    {
      text: `${it.current ? '▶️ ' : `${i + 1}. `}${title(it).slice(0, 24)}`,
      callback_data: `dg:sw:${it.meta.id}`,
    },
  ])
  rows.push([{ text: '🆕 Новый диалог', callback_data: 'dg:new' }])

  const text = [
    `💬 Мои диалоги (${items.length})`,
    '',
    ...lines,
    '',
    'Переключиться — кнопкой или /switch <номер>.',
    'Удалить диалог: откройте его и /delete, либо кнопка ниже.',
  ].join('\n')

  // кнопки удаления для не-текущих диалогов
  const delRow = items.slice(0, 5).map((it, i) => ({
    text: `🗑 ${i + 1}`,
    callback_data: `dg:del:${it.meta.id}`,
  }))
  if (delRow.length > 0) rows.push(delRow)

  if (editTo) await editMessage(env, chatId, editTo, text, { keyboard: { inline_keyboard: rows } })
  else await sendMessage(env, chatId, text, { keyboard: { inline_keyboard: rows } })
}

async function switchByArg(ctx: CommandContext, arg: string): Promise<void> {
  const { items } = await listDialogs(ctx.env, ctx.chatId)

  const byIndex = Number(arg)
  let target = Number.isFinite(byIndex) && byIndex > 0 ? items[byIndex - 1] : undefined
  if (!target) target = items.find((it) => it.meta.id === arg || shortId(it.meta.id) === arg)

  if (!target) {
    await sendMessage(ctx.env, ctx.chatId, `Диалог «${arg}» не найден. Список: /chats`)
    return
  }
  await switchTo(ctx.env, ctx.chatId, target.meta.id)
}

async function switchTo(env: Env, chatId: number, id: string): Promise<void> {
  const dialog = await switchDialog(env, chatId, id)
  if (!dialog) {
    await sendMessage(env, chatId, 'Диалог не найден — возможно, удалён. /chats')
    return
  }
  const chars = dialog.messages.reduce((n, m) => n + m.content.length, 0)
  await sendMessage(
    env,
    chatId,
    [
      `▶️ Текущий диалог: «${dialog.title}»`,
      dialog.messages.length > 0
        ? `В контексте ${dialog.messages.length} сообщений (${chars} символов).`
        : 'Контекст пуст — начинаем с чистого листа.',
      dialog.system ? `Системный промпт: ${dialog.system.slice(0, 60)}…` : 'Системный промпт: —',
    ].join('\n'),
    { keyboard: { inline_keyboard: [[{ text: '💬 Все диалоги', callback_data: 'dg:list' }]] } },
  )
}

export async function switchByCallback(env: Env, chatId: number, id: string, messageId?: number): Promise<void> {
  const dialog = await switchDialog(env, chatId, id)
  if (!dialog) {
    await sendMessage(env, chatId, 'Диалог не найден. /chats')
    return
  }
  const chars = dialog.messages.reduce((n, m) => n + m.content.length, 0)
  const text = [
    `▶️ Текущий диалог: «${dialog.title}»`,
    dialog.messages.length > 0
      ? `В контексте ${dialog.messages.length} сообщений (${chars} символов).`
      : 'Контекст пуст — начинаем с чистого листа.',
  ].join('\n')
  const keyboard = {
    inline_keyboard: [
      [{ text: '💬 Все диалоги', callback_data: 'dg:list' }],
      [{ text: '🆕 Новый', callback_data: 'dg:new' }],
    ],
  }
  if (messageId) await editMessage(env, chatId, messageId, text, { keyboard })
  else await sendMessage(env, chatId, text, { keyboard })
}

export async function deleteDialogByCallback(env: Env, chatId: number, id: string, messageId?: number): Promise<void> {
  const { items } = await listDialogs(env, chatId)
  const target = items.find((it) => it.meta.id === id)
  if (!target) {
    await sendMessage(env, chatId, 'Диалог уже удалён. /chats')
    return
  }
  if (items.length === 1) {
    await sendMessage(env, chatId, 'Это последний диалог — удалять нечего. Очистить: /clear')
    return
  }
  await deleteDialog(env, chatId, id)
  await showChats(env, chatId, messageId)
}

async function handleDelete(ctx: CommandContext, args: string): Promise<void> {
  const { items } = await listDialogs(ctx.env, ctx.chatId)
  if (!args.trim()) {
    const { dialog } = await getCurrentDialog(ctx.env, ctx.chatId)
    if (items.length <= 1) {
      await sendMessage(ctx.env, ctx.chatId, 'Это последний диалог. Очистить содержимое: /clear')
      return
    }
    await deleteDialog(ctx.env, ctx.chatId, dialog.id)
    await sendMessage(ctx.env, ctx.chatId, `🗑 Диалог «${dialog.title}» удалён.`)
    return
  }
  const n = Number(args.trim())
  const target = Number.isFinite(n) && n > 0 ? items[n - 1] : undefined
  if (!target) {
    await sendMessage(ctx.env, ctx.chatId, 'Не понял номер. Список: /chats')
    return
  }
  await deleteDialog(ctx.env, ctx.chatId, target.meta.id)
  await sendMessage(ctx.env, ctx.chatId, `🗑 Диалог «${target.dialog?.title ?? target.meta.title}» удалён.`)
}

/* ------------------------------ тексты ------------------------------ */

async function providerOf(ctx: CommandContext): Promise<string> {
  return (await loadUser(ctx.env, ctx.chatId)).provider
}

async function helpText(ctx: CommandContext): Promise<string> {
  const { user, dialog } = await getCurrentDialog(ctx.env, ctx.chatId)
  const providers = getProviders(ctx.env)
  const def = providers[user.provider]
  const key = await resolveApiKey(ctx.env, user.provider)
  const admin = isAdmin(ctx.env, ctx.userId)

  return [
    '🤖 Приватный бот к LLM.',
    '',
    `Провайдер: ${def?.label ?? user.provider}`,
    `Модель: ${user.models[user.provider] ?? (def?.defaultModel || 'не выбрана')}`,
    `Ключ: ${key ? '✅ есть' : '❌ нет'}`,
    `Роль: ${admin ? 'администратор' : 'пользователь'}`,
    `Диалог: «${dialog.title}»`,
    '',
    'Просто напишите сообщение — отвечу с учётом контекста текущего диалога.',
    '',
    'Команды:',
    ...BOT_COMMANDS.filter((c) => admin || !ADMIN_ONLY_COMMANDS.has(c.command)).map(
      (c) => `/${c.command} — ${c.description}`,
    ),
    '',
    'Ключи хранятся зашифрованными (AES-GCM), история — только рабочий контекст в KV.',
  ].join('\n')
}

async function handleStatus(ctx: CommandContext): Promise<void> {
  const { user, dialog } = await getCurrentDialog(ctx.env, ctx.chatId)
  const { items } = await listDialogs(ctx.env, ctx.chatId)
  const def = getProviders(ctx.env)[user.provider]
  const envKey = def ? ctx.env[def.keyEnv] : undefined
  const kvKey = (await ctx.env.STATE.get(`key:${user.provider}`)) ? true : false
  const admin = adminId(ctx.env)
  const limits = resolveLimits(ctx.env, user, isAdmin(ctx.env, ctx.userId))
  const chars = dialog.messages.reduce((n, m) => n + m.content.length, 0)

  await sendMessage(
    ctx.env,
    ctx.chatId,
    [
      `Провайдер: ${def?.label ?? user.provider}`,
      `Модель: ${user.models[user.provider] ?? def?.defaultModel ?? '—'}${(await modelSupportsVision(ctx.env, user.provider, user.models[user.provider] ?? def?.defaultModel ?? '')) ? ' 🖼 (видит картинки)' : ' (только текст)'}`,
      `Диалог: «${dialog.title}» (${items.length} всего)`,
      `Системный промпт: ${dialog.system ? dialog.system.slice(0, 80) : '—'}`,
      `Ключ: ${kvKey ? 'в KV (зашифрован)' : envKey ? 'в секретах воркера' : 'нет'}`,
      `Контекст: ${dialog.messages.length} сообщений, ${chars} символов`,
      `Токены: ${dialog.usage.requests} запросов · вход ${dialog.usage.prompt} · выход ${dialog.usage.completion}`,
      dialog.lastUsage
        ? `Последний ответ: вход ${dialog.lastUsage.prompt} (кэш ${dialog.lastUsage.cached ?? 0}), выход ${dialog.lastUsage.completion}`
        : 'Последний ответ: —',
      `Размышления: ${thinkLabel(user.provider, user.models[user.provider] ?? def?.defaultModel ?? '', (user.thinking ?? 'off') as ThinkLevel)}`,
      `Бюджеты размышлений: ${reasoningKnob(user.provider, user.models[user.provider] ?? def?.defaultModel ?? '').kind === 'chat_template'
        ? (['low', 'medium', 'high'] as const)
            .map((l) => `${l} ${formatNumber(effectiveBudget(l, limits.maxOut, user.thinkBudgets))}`)
            .join(' · ')
        : '—'}`,
      `Лимиты: ответ ${formatNumber(limits.maxOut)} ток · вход ${formatNumber(limits.maxCtx)} ток`,
      `Большие ответы: ${user.big ? 'без вопросов' : 'с подтверждением'} (/big)`,
      `Интернет: ${user.web !== false ? 'включён' : 'выключен'} (/web)`,
      `Админ: ${admin ?? 'не настроен'}${isAdmin(ctx.env, ctx.userId) ? ' (вы)' : ''}`,
      `Доступ: ${isAdmin(ctx.env, ctx.userId) ? 'админ' : 'пользователь'}`,
      `Обновлён: ${new Date(dialog.updatedAt).toISOString()}`,
    ].join('\n'),
  )
}

async function handleThink(ctx: CommandContext, args: string): Promise<void> {
  const user = await loadUser(ctx.env, ctx.chatId)
  const provider = user.provider
  const model = user.models[provider] ?? getProviders(ctx.env)[provider]?.defaultModel ?? ''
  const knob = reasoningKnob(provider, model)
  const arg = args.trim().toLowerCase()

  const current = (user.thinking ?? 'off') as ThinkLevel

  if (!arg) {
    const lines = [
      `🧠 Размышления: ${thinkLabel(provider, model, current)}`,
      `Модель: ${model || '—'}`,
      '',
    ]

    if (knob.kind === 'none') {
      lines.push(`Эта модель не поддерживает уровни: ${knob.note ?? 'недоступно'}.`)
    } else {
      const limits = resolveLimits(ctx.env, user, isAdmin(ctx.env, ctx.userId))
      const row = (level: 'low' | 'medium' | 'high', desc: string) =>
        `  ${level.padEnd(6)} — ${desc}, бюджет ${formatNumber(effectiveBudget(level, limits.maxOut, user.thinkBudgets))} токенов`

      lines.push('Уровни:')
      lines.push(row('low', 'короткие'))
      lines.push(row('medium', 'средние'))
      lines.push(row('high', 'подробные'))
      lines.push('')
      lines.push('Сменить: /think low')
      lines.push('Бюджеты: /thinkbudget (админ)')
      lines.push('Размышления приходят файлом и в контекст диалога не попадают.')
    }

    await sendMessage(ctx.env, ctx.chatId, lines.join('\n'))
    return
  }

  if (knob.kind === 'none') {
    await sendMessage(ctx.env, ctx.chatId, `У модели ${model} нет уровней размышлений: ${knob.note ?? 'недоступно'}.`)
    return
  }

  const normalized = arg === 'on' || arg === 'вкл' ? 'medium' : arg === 'выкл' ? 'off' : arg
  if (!THINK_LEVELS.includes(normalized as ThinkLevel)) {
    await sendMessage(ctx.env, ctx.chatId, 'Использование: /think off | low | medium | high')
    return
  }

  user.thinking = normalized as ThinkLevel
  await saveUser(ctx.env, ctx.chatId, user)

  const note =
    normalized === 'off'
      ? '⚡ Размышления выключены — отвечаю быстрее.'
      : `🧠 Размышления: ${thinkLabel(provider, model, normalized as ThinkLevel)}.\nФайл с размышлениями придёт после ответа.`

  await sendMessage(ctx.env, ctx.chatId, note)
}

async function handleWeb(ctx: CommandContext, args: string): Promise<void> {
  const user = await loadUser(ctx.env, ctx.chatId)
  const admin = isAdmin(ctx.env, ctx.userId)
  const arg = args.trim().toLowerCase()
  const enabled = user.web !== false

  if (!arg) {
    const provider = ctx.env.GOOGLE_CSE_KEY && ctx.env.GOOGLE_CSE_CX ? 'Google (по ключу)' : 'Bing (без ключа)'
    await sendMessage(
      ctx.env,
      ctx.chatId,
      [
        `🌐 Интернет: ${enabled ? '✅ включён' : '❌ выключен'}`,
        `Поиск: ${provider}`,
        'Лимит: 40 обращений в час',
        '',
        'Что умеет:',
        '• web_search — найти в интернете',
        '• open_url — открыть страницу и прочитать текст',
        '',
        'Модель сама решает, когда их звать. Ссылки в ответе — откуда взято.',
        'Содержимое страниц считается недоверенным и не может менять поведение бота.',
        '',
        admin ? 'Переключить: /web on | /web off' : 'Менять может только админ.',
      ].join('\n'),
    )
    return
  }

  if (!admin) {
    await sendMessage(ctx.env, ctx.chatId, '🔒 Переключать доступ в интернет может только админ.')
    return
  }

  if (arg === 'on' || arg === 'вкл') {
    user.web = true
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.chatId, '🌐 Интернет включён: ищу и открываю ссылки.')
    return
  }
  if (arg === 'off' || arg === 'выкл') {
    user.web = false
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.chatId, '📵 Интернет выключен: отвечаю только по своим знаниям.')
    return
  }

  await sendMessage(ctx.env, ctx.chatId, 'Использование: /web on | /web off')
}

async function handleVision(ctx: CommandContext, args: string): Promise<void> {
  const user = await loadUser(ctx.env, ctx.chatId)
  const provider = user.provider
  const model = user.models[provider] ?? getProviders(ctx.env)[provider]?.defaultModel ?? ''
  const admin = isAdmin(ctx.env, ctx.userId)
  const arg = args.trim().toLowerCase()

  const override = await getVisionOverride(ctx.env, provider, model)
  const supports = await modelSupportsVision(ctx.env, provider, model)
  const list = await visionModels(ctx.env, provider)

  if (!arg) {
    const lines = [
      `🖼 Модель: ${model || '—'}`,
      `Картинки: ${supports ? '✅ принимает' : '❌ только текст'}${override !== null ? ` (задано вручную: ${override ? 'вкл' : 'выкл'})` : ''}`,
      '',
      list.length > 0
        ? `С поддержкой изображений:\n${list.slice(0, 10).map((m: string) => `• ${m}`).join('\n')}`
        : 'У этого провайдера нет моделей с поддержкой изображений.',
      '',
      admin ? 'Принудительно: /vision on | /vision off | /vision auto' : 'Менять может только админ.',
    ]
    await sendMessage(ctx.env, ctx.chatId, lines.join('\n'))
    return
  }

  if (!admin) {
    await sendMessage(ctx.env, ctx.chatId, '🔒 Переопределять возможности модели может только админ.')
    return
  }

  if (arg === 'on' || arg === 'вкл') {
    await setVisionOverride(ctx.env, provider, model, true)
    await sendMessage(ctx.env, ctx.chatId, `✅ Модель ${model} будет получать картинки.`)
    return
  }
  if (arg === 'off' || arg === 'выкл') {
    await setVisionOverride(ctx.env, provider, model, false)
    await sendMessage(ctx.env, ctx.chatId, `✅ Модель ${model} будет считаться текстовой.`)
    return
  }
  if (arg === 'auto' || arg === 'авто') {
    await setVisionOverride(ctx.env, provider, model, null)
    await sendMessage(ctx.env, ctx.chatId, '✅ Вернул автоматическое определение.')
    return
  }

  await sendMessage(ctx.env, ctx.chatId, 'Использование: /vision on | off | auto')
}

async function handleThinkBudget(ctx: CommandContext, args: string): Promise<void> {
  const user = await loadUser(ctx.env, ctx.chatId)
  const admin = isAdmin(ctx.env, ctx.userId)
  const provider = user.provider
  const model = user.models[provider] ?? getProviders(ctx.env)[provider]?.defaultModel ?? ''
  const knob = reasoningKnob(provider, model)
  const limits = resolveLimits(ctx.env, user, admin)
  const arg = args.trim().toLowerCase()

  if (knob.kind === 'none') {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      `У модели ${model || '—'} нет управляемых размышлений: ${knob.note ?? 'недоступно'}.`,
    )
    return
  }

  if (knob.kind === 'effort') {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      'Эта модель управляется уровнем (reasoning_effort), а не бюджетом токенов. /think low|medium|high',
    )
    return
  }

  const row = (level: 'low' | 'medium' | 'high') => {
    const own = user.thinkBudgets?.[level]
    const eff = effectiveBudget(level, limits.maxOut, user.thinkBudgets)
    const tail = own && own !== eff ? ` (задан ${formatNumber(own)}, урезан лимитом ответа)` : ''
    return `${level.padEnd(6)} — ${formatNumber(eff)} токенов${tail}`
  }

  if (!arg) {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      [
        '🧠 Бюджет размышлений по уровням:',
        '',
        row('low'),
        row('medium'),
        row('high'),
        '',
        `Предел: ${formatNumber(REASONING_BUDGET_MAX)} токенов.`,
        'Значение урезается, если больше /maxout — бюджет обязан быть меньше ответа.',
        '',
        admin
          ? 'Изменить: /thinkbudget low 4096\nСбросить всё: /thinkbudget reset'
          : 'Менять может только админ.',
      ].join('\n'),
    )
    return
  }

  if (!admin) {
    await sendMessage(ctx.env, ctx.chatId, '🔒 Менять бюджеты размышлений может только админ.')
    return
  }

  if (arg === 'reset') {
    user.thinkBudgets = {}
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.chatId, '✅ Бюджеты размышлений сброшены к значениям по умолчанию.')
    return
  }

  const [levelRaw, valueRaw] = arg.split(/\s+/)
  const level = levelRaw as 'low' | 'medium' | 'high'
  if (!['low', 'medium', 'high'].includes(level)) {
    await sendMessage(ctx.env, ctx.chatId, 'Использование: /thinkbudget low|medium|high <токены>')
    return
  }

  const value = Number((valueRaw ?? '').replace(/[^\d]/g, ''))
  if (!Number.isFinite(value) || value < 256) {
    await sendMessage(ctx.env, ctx.chatId, 'Использование: /thinkbudget low|medium|high <токены> (не меньше 256)')
    return
  }

  if (value > REASONING_BUDGET_MAX) {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      `Предел ${formatNumber(REASONING_BUDGET_MAX)} токенов. Значение ${formatNumber(value)} не применено.`,
    )
    return
  }

  user.thinkBudgets = { ...(user.thinkBudgets ?? {}), [level]: value }
  await saveUser(ctx.env, ctx.chatId, user)

  const eff = effectiveBudget(level, limits.maxOut, user.thinkBudgets)
  const note =
    eff < value
      ? `\n⚠️ Фактически будет ${formatNumber(eff)}: бюджет не может превышать /maxout минус запас.`
      : ''

  await sendMessage(ctx.env, ctx.chatId, `✅ ${level}: ${formatNumber(value)} токенов на размышления.${note}`)
}

async function handleLimitCommand(ctx: CommandContext, kind: 'maxout' | 'maxctx', args: string): Promise<void> {
  const user = await loadUser(ctx.env, ctx.chatId)
  const admin = isAdmin(ctx.env, ctx.userId)
  const limits = resolveLimits(ctx.env, user, admin)
  const arg = args.trim()

  const isOut = kind === 'maxout'
  const label = isOut ? 'Потолок ответа' : 'История во входе'
  const current = isOut ? limits.maxOut : limits.maxCtx
  const ceiling = admin ? (isOut ? ADMIN_MAX_OUT : ADMIN_MAX_CTX) : isOut ? DEFAULT_MAX_OUT : DEFAULT_MAX_CTX
  const unit = 'токенов'

  if (!arg) {
    const lines = [
      `${isOut ? '🎯' : '📚'} ${label}: ${formatNumber(current)} ${unit}`,
      `Максимум для вас: ${formatNumber(ceiling)}`,
      '',
    ]
    if (isOut) {
      lines.push('Это предел ответа, а не размер запроса: модель останавливается сама.')
      lines.push(`По умолчанию ${formatNumber(DEFAULT_MAX_OUT)}; больше — только админ и через /big.`)
    } else {
      lines.push(`История обрезается до этого объёма. По умолчанию ${formatNumber(admin ? ADMIN_DEFAULT_MAX_CTX : DEFAULT_MAX_CTX)}.`)
    }
    if (admin) lines.push('', `Изменить: /${kind} <число>`)
    await sendMessage(ctx.env, ctx.chatId, lines.join('\n'))
    return
  }

  if (!admin) {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      `Менять ${label.toLowerCase()} может только админ. У вас ${formatNumber(current)} ${unit}.`,
    )
    return
  }

  const value = Number(arg.replace(/[^\d]/g, ''))
  if (!Number.isFinite(value) || value < 256) {
    await sendMessage(ctx.env, ctx.chatId, `Использование: /${kind} <число> (не меньше 256)`)
    return
  }

  if (value > ceiling) {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      `Максимум ${formatNumber(ceiling)} ${unit}. Значение ${formatNumber(value)} не применено.`,
    )
    return
  }

  if (isOut) user.maxOut = value
  else user.maxCtx = value
  await saveUser(ctx.env, ctx.chatId, user)

  const extra =
    isOut && value > DEFAULT_MAX_OUT
      ? '\n\n⚠️ Больше 8 192 токенов: такие ответы спрашивают подтверждение. Отключить вопросы — /big on.'
      : ''

  await sendMessage(
    ctx.env,
    ctx.chatId,
    `✅ ${label}: ${formatNumber(value)} ${unit}.${extra}`,
  )
}

async function handleBig(ctx: CommandContext, args: string): Promise<void> {
  const admin = isAdmin(ctx.env, ctx.userId)
  if (!admin) {
    await sendMessage(ctx.env, ctx.chatId, '🔒 Команда только для администратора бота.')
    return
  }

  const user = await loadUser(ctx.env, ctx.chatId)
  const arg = args.trim().toLowerCase()

  if (!arg) {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      [
        `Большие ответы без подтверждения: ${user.big ? 'включены' : 'выключены'}.`,
        '',
        'Когда выключено и /maxout больше 8 192, бот спрашивает разрешение',
        'на каждый потенциально длинный ответ.',
      ].join('\n'),
    )
    return
  }

  if (arg === 'on' || arg === 'вкл') {
    user.big = true
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.chatId, '✅ Большие ответы идут без вопросов.')
    return
  }
  if (arg === 'off' || arg === 'выкл') {
    user.big = false
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.chatId, '⚠️ Большие ответы снова требуют подтверждения.')
    return
  }

  await sendMessage(ctx.env, ctx.chatId, 'Использование: /big on | /big off')
}

async function handleContext(ctx: CommandContext): Promise<void> {
  const { dialog } = await getCurrentDialog(ctx.env, ctx.chatId)
  if (dialog.messages.length === 0) {
    await sendMessage(ctx.env, ctx.chatId, `Диалог «${dialog.title}» пуст. Следующее сообщение начнёт его.`)
    return
  }
  const tail = dialog.messages
    .slice(-6)
    .map((m) => `${m.role === 'user' ? '👤' : '🤖'} ${m.content.replace(/\s+/g, ' ').slice(0, 120)}`)
    .join('\n')
  const chars = dialog.messages.reduce((n, m) => n + m.content.length, 0)
  await sendMessage(
    ctx.env,
    ctx.chatId,
    `«${dialog.title}»: ${dialog.messages.length} сообщений (${chars} символов).\n\n${tail}`,
  )
}

async function handleSystem(ctx: CommandContext, args: string): Promise<void> {
  const { dialog } = await getCurrentDialog(ctx.env, ctx.chatId)
  const value = args.trim()

  if (!value) {
    await sendMessage(
      ctx.env,
      ctx.chatId,
      dialog.system
        ? `Системный промпт диалога «${dialog.title}»:\n\n${dialog.system}\n\nСбросить: /system -`
        : 'Системный промпт не задан. /system <текст> (действует только на текущий диалог)',
    )
    return
  }

  if (value === '-' || value.toLowerCase() === 'reset') {
    dialog.system = null
    await saveDialog(ctx.env, ctx.chatId, dialog)
    await sendMessage(ctx.env, ctx.chatId, 'Системный промпт сброшен.')
    return
  }

  dialog.system = value.slice(0, 4000)
  await saveDialog(ctx.env, ctx.chatId, dialog)
  await sendMessage(ctx.env, ctx.chatId, `✅ Системный промпт сохранён для диалога «${dialog.title}».`)
}

/* ------------------------------ провайдеры ------------------------------ */

async function showProviders(ctx: CommandContext): Promise<void> {
  const user = await loadUser(ctx.env, ctx.chatId)
  const providers = getProviders(ctx.env)
  const rows = Object.values(providers).map((p) => [
    { text: `${p.id === user.provider ? '✅ ' : ''}${p.label}`, callback_data: `pv:${p.id}` },
  ])
  await sendMessage(ctx.env, ctx.chatId, 'Выберите провайдера:', { keyboard: { inline_keyboard: rows } })
}

/* ------------------------------ модели ------------------------------ */

async function loadModelIds(env: Env, provider: string, force = false): Promise<string[]> {
  if (!force) {
    const cached = await getModelCache(env, provider)
    if (cached && cached.length > 0) return cached
  }
  const def = getProviders(env)[provider]
  const key = await resolveApiKey(env, provider)
  if (!def) throw new Error('неизвестный провайдер')
  if (!key) throw new Error('нет ключа')
  const res = await fetchModels(def.baseUrl, key, AbortSignal.timeout(12_000))
  const chat = res.ids.filter(isChatModel)
  if (chat.length > 0) await saveModelCache(env, provider, chat, res.tools, res.vision)
  return chat
}

export async function showModels(
  env: Env,
  chatId: number,
  provider: string,
  page: number,
  filter?: string,
  editTo?: number,
): Promise<void> {
  let all: string[]
  try {
    all = await loadModelIds(env, provider)
  } catch (e) {
    const hint = e instanceof Error && e.message === 'нет ключа' ? 'Сначала задайте ключ: /key <провайдер> <ключ>' : humanizeLlmError(e)
    await sendMessage(env, chatId, `Не удалось получить список моделей.\n${hint}`)
    return
  }

  const user = await loadUser(env, chatId)
  const def = getProviders(env)[provider]
  const filtered = filter
    ? all.filter((id) => id.toLowerCase().includes(filter.toLowerCase()))
    : all.filter(isChatModel)

  if (filtered.length === 0) {
    await sendMessage(env, chatId, `По фильтру «${filter}» ничего не найдено. Всего моделей: ${all.length}.`)
    return
  }

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE))
  const p = Math.min(Math.max(page, 0), pages - 1)
  const slice = filtered.slice(p * PAGE, p * PAGE + PAGE)

  const current = user.models[provider]
  const cache = await getModelCacheFull(env, provider)

  const visionOf = (id: string) =>
    cache?.vision[id] === true || visionByName(id) === true

  const rows = slice.map((id) => {
    const mark = current === id ? '✅ ' : ''
    const free = def && isFreeModel(def, id) ? ' 🆓' : ''
    const eye = visionOf(id) ? ' 🖼' : ''
    return [{ text: `${mark}${id}${free}${eye}`, callback_data: `ms:${provider}:${all.indexOf(id)}` }]
  })

  if (!filter && pages > 1) {
    rows.push([
      { text: '◀️', callback_data: `ml:${provider}:${Math.max(0, p - 1)}` },
      { text: `${p + 1}/${pages}`, callback_data: `ml:${provider}:${p}` },
      { text: '▶️', callback_data: `ml:${provider}:${Math.min(pages - 1, p + 1)}` },
    ])
  }

  const text = [
    `Модели ${def?.label ?? provider}${filter ? ` · фильтр «${filter}»` : ''}`,
    `стр. ${p + 1}/${pages} · всего ${filtered.length}`,
    current ? `сейчас: ${current}` : `сейчас: по умолчанию (${def?.defaultModel ?? '—'})`,
    '🖼 — принимает картинки',
  ].join('\n')

  if (editTo) {
    await editMessage(env, chatId, editTo, text, { keyboard: { inline_keyboard: rows } })
  } else {
    await sendMessage(env, chatId, text, { keyboard: { inline_keyboard: rows } })
  }
}

/* ------------------------------ ключи ------------------------------ */

async function handleKey(ctx: CommandContext, args: string): Promise<void> {
  const [rawProvider, ...rest] = args.trim().split(/\s+/)
  const providers = getProviders(ctx.env)

  if (!rawProvider) {
    const lines: string[] = ['Ключи провайдеров:', '']
    for (const p of Object.values(providers)) {
      const key = await resolveApiKey(ctx.env, p.id)
      lines.push(`${p.label}: ${key ? `✅ ${maskKey(key)}` : '❌ нет'}`)
    }
    lines.push('', 'Задать: /key <провайдер> <ключ>', `Провайдеры: ${Object.keys(providers).join(', ')}`, 'Удалить: /key <провайдер> -')
    await sendMessage(ctx.env, ctx.chatId, lines.join('\n'))
    return
  }

  const provider = rawProvider.toLowerCase()
  const def = providers[provider]
  if (!def) {
    await sendMessage(ctx.env, ctx.chatId, `Неизвестный провайдер. Доступны: ${Object.keys(providers).join(', ')}`)
    return
  }

  if (ctx.msg.chat.type !== 'private') {
    await sendMessage(ctx.env, ctx.chatId, 'Ключи принимаю только в личке — в группе сообщение видят все.')
    return
  }

  const value = rest.join(' ').trim()
  if (!value) {
    const key = await resolveApiKey(ctx.env, provider)
    await sendMessage(ctx.env, ctx.chatId, key ? `Ключ ${def.label}: ✅ ${maskKey(key)}` : `Ключ ${def.label} не задан. /key ${provider} <ключ>`)
    return
  }

  // сообщение с ключом удаляем сразу, до любых ответов
  await deleteMessage(ctx.env, ctx.chatId, ctx.msg.message_id)

  if (value === '-') {
    await deleteApiKey(ctx.env, provider)
    await sendMessage(ctx.env, ctx.chatId, `Ключ ${def.label} удалён из KV.`)
    return
  }

  if (value.length < 10 || /\s/.test(value)) {
    await sendMessage(ctx.env, ctx.chatId, 'Похоже на опечатку: ключ слишком короткий или содержит пробелы. Попробуйте ещё раз.')
    return
  }

  await saveApiKey(ctx.env, provider, value)
  await sendMessage(ctx.env, ctx.chatId, `🔐 Ключ ${def.label} сохранён (${maskKey(value)}) и зашифрован. Проверить: /ping ${provider}`)
}

/* ------------------------------ диагностика ------------------------------ */

async function handlePing(ctx: CommandContext, args: string): Promise<void> {
  const provider = (args.trim().toLowerCase() || (await providerOf(ctx)))
  const def = getProviders(ctx.env)[provider]
  if (!def) {
    await sendMessage(ctx.env, ctx.chatId, `Неизвестный провайдер. Доступны: ${Object.keys(getProviders(ctx.env)).join(', ')}`)
    return
  }
  const key = await resolveApiKey(ctx.env, provider)
  if (!key) {
    await sendMessage(ctx.env, ctx.chatId, `Ключ ${def.label} не задан: /key ${provider} <ключ>`)
    return
  }

  const t0 = Date.now()
  try {
    const res = await fetchModels(def.baseUrl, key, AbortSignal.timeout(12_000))
    const ms = Date.now() - t0
    const chat = res.ids.filter(isChatModel)
    await saveModelCache(ctx.env, provider, chat, res.tools, res.vision)
    const withTools = Object.values(res.tools).filter(Boolean).length
    const withVision = Object.values(res.vision).filter(Boolean).length
    const notes = [
      Object.keys(res.tools).length > 0 ? `tools: ${withTools}` : '',
      Object.keys(res.vision).length > 0 ? `vision: ${withVision}` : '',
    ].filter(Boolean)
    const tail = notes.length > 0 ? ` · ${notes.join(' · ')}` : ''
    await sendMessage(ctx.env, ctx.chatId, `✅ ${def.label} · ${ms} мс · моделей: ${chat.length}${tail}`)
  } catch (e) {
    const ms = Date.now() - t0
    await sendMessage(ctx.env, ctx.chatId, `❌ ${def.label} · ${ms} мс\n${humanizeLlmError(e)}`)
  }
}

/* ------------------------------ выбор из кнопок ------------------------------ */

export async function applyProvider(env: Env, chatId: number, provider: string, messageId?: number): Promise<void> {
  const def = getProviders(env)[provider]
  if (!def) return
  const user = await loadUser(env, chatId)
  user.provider = provider
  await saveUser(env, chatId, user)

  const current = user.models[provider] ?? def.defaultModel
  const text = [
    `✅ Провайдер: ${def.label}`,
    `Модель: ${current}${user.models[provider] ? '' : ' (по умолчанию)'}`,
    '',
    'Модели этого провайдера — кнопкой ниже или /model.',
  ].join('\n')
  const keyboard = { inline_keyboard: [[{ text: '📋 Модели', callback_data: `pm:${provider}` }]] }
  if (messageId) await editMessage(env, chatId, messageId, text, { keyboard })
  else await sendMessage(env, chatId, text, { keyboard })
}

export async function applyModel(env: Env, chatId: number, provider: string, index: number, messageId?: number): Promise<void> {
  const ids = await getModelCache(env, provider)
  const model = ids?.[index]
  if (!model) {
    await sendMessage(env, chatId, 'Список моделей устарел. Откройте /model заново.')
    return
  }
  const user = await loadUser(env, chatId)
  user.provider = provider
  user.models[provider] = model
  await saveUser(env, chatId, user)

  const text = `✅ Модель: ${model}\nПровайдер: ${getProviders(env)[provider]?.label ?? provider}\n\nКонтекст сохранён. /new — новый диалог, /clear — очистить текущий.`
  if (messageId) await editMessage(env, chatId, messageId, text, { keyboard: { inline_keyboard: [] } })
  else await sendMessage(env, chatId, text)
}
