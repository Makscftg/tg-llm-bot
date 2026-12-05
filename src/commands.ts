import type { Env, TgMessage } from './types'
import { runnerKey, targetOf, type SendTarget } from './target'
import { deleteMessage, editMessage, sendMessage, tgCall } from './tg'
import { getProviders, isFreeModel } from './providers'
import { fetchModels, humanizeLlmError } from './llm'
import { isChatModel, visionByName } from './providers'
import { adminId, approveUser, isAdmin, listAccess, removeUser, rejectUser } from './access'
import { showHelp, showStart } from './help'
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
  getDialogForTarget,
  getModelCache,
  getModelCacheFull,
  hasStoredApiKey,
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
} from './db'

export const BOT_COMMANDS = [
  { command: 'start', description: 'Начать заново' },
  { command: 'help', description: 'Справка по разделам' },
  { command: 'new', description: 'Новый диалог' },
  { command: 'chats', description: 'Мои диалоги' },
  { command: 'last', description: 'Повторить последний ответ' },
  { command: 'model', description: 'Выбрать модель' },
  { command: 'provider', description: 'Сменить провайдера' },
  { command: 'web', description: 'Интернет: on/off' },
  { command: 'status', description: 'Подробные настройки' },
  { command: 'stop', description: 'Остановить генерацию' },
  { command: 'users', description: 'Пользователи (админ)' },
  { command: 'pending', description: 'Заявки (админ)' },
  { command: 'add', description: 'Выдать доступ (админ)' },
  { command: 'remove', description: 'Отозвать доступ (админ)' },
] as const

export const ADMIN_ONLY_COMMANDS = new Set(['users', 'pending', 'add', 'remove', 'big'])

const PAGE = 6

export interface CommandContext {
  env: Env
  msg: TgMessage
  chatId: number
  userId: number
  /** id темы форум-группы; undefined — личка или General */
  threadId?: number
  /** Куда отвечать: чат + тема */
  target: SendTarget
  /** Группа: General — управление, тема — диалог */
  isGroup?: boolean
}

export async function handleCommand(ctx: CommandContext, command: string, args: string): Promise<boolean> {
  switch (command) {
    case 'start':
      await showStart(ctx.env, ctx.target)
      return true

    case 'help':
      await showHelp(ctx.env, ctx.target, ctx.userId, args.trim() || undefined)
      return true

    case 'new': {
      const raw = args.trim()
      const title = raw ? titleFrom(raw) : 'Новый диалог'

      // В теме новая тема не создаётся: General — единственная управляющая комната.
      if (ctx.isGroup && ctx.threadId) {
        await sendMessage(
          ctx.env,
          ctx.target,
          '🆕 Новая тема создаётся в General: `/new <название>`.',
        )
        return true
      }

      if (ctx.isGroup) {
        const name = (raw || 'Новый диалог').replace(/\s+/g, ' ').trim().slice(0, 128) || 'Новый диалог'
        try {
          const created = await tgCall<{ message_thread_id: number }>(ctx.env, 'createForumTopic', {
            chat_id: ctx.chatId,
            name,
          })
          const threadId = created.message_thread_id
          const dialog = await createDialog(ctx.env, ctx.chatId, name, threadId)
          const topicTarget = targetOf(ctx.chatId, threadId)
          await sendMessage(
            ctx.env,
            topicTarget,
            [
              `🆕 Тема «${dialog.title}» создана — это отдельный диалог.`,
              'Модель и системный промпт начинаются с чистого листа.',
              '',
              'Пишите вопрос прямо здесь. Список тем — /chats в General.',
            ].join('\n'),
          )
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          await sendMessage(
            ctx.env,
            ctx.target,
            [
              '❌ Не удалось создать тему.',
              'Проверьте, что бот — админ группы с правом «Manage topics».',
              '',
              msg,
            ].join('\n'),
          )
        }
        return true
      }

      const dialog = await createDialog(ctx.env, ctx.chatId, title)
      await sendMessage(
        ctx.env,
        ctx.target,
        `🆕 Новый диалог: «${dialog.title}».\nМодель и системный промпт начинаются с чистого листа.\n\nВсе диалоги: /chats`,
      )
      return true
    }

    case 'chats':
      if (ctx.isGroup && ctx.threadId) {
        await sendMessage(ctx.env, ctx.target, '📚 Список тем — в General: /chats')
        return true
      }
      await showChats(ctx.env, ctx.target, ctx.threadId)
      return true

    case 'last': {
      if (ctx.isGroup && !ctx.threadId) {
        await sendMessage(ctx.env, ctx.target, 'В General нет диалога. Откройте тему или создайте /new.')
        return true
      }
      const { dialog } = await getDialogForTarget(ctx.env, ctx.chatId, ctx.threadId ?? 0)
      const last = [...dialog.messages].reverse().find((m) => m.role === 'assistant')
      if (!last) {
        await sendMessage(ctx.env, ctx.target, 'В текущем диалоге ещё нет ответов модели.')
        return true
      }
      await sendMessage(ctx.env, ctx.target, last.content)
      return true
    }

    case 'delete':
      await handleDelete(ctx, args)
      return true

    case 'switch': {
      if (ctx.isGroup) {
        await sendMessage(ctx.env, ctx.target, 'В группе диалог выбирается темой. Переключение не нужно.')
        return true
      }
      const arg = args.trim()
      if (!arg) {
        await showChats(ctx.env, ctx.target, ctx.threadId)
        return true
      }
      await switchByArg(ctx, arg)
      return true
    }

    case 'rename': {
      const title = args.trim()
      if (!title) {
        await sendMessage(ctx.env, ctx.target, 'Использование: /rename <новое название>')
        return true
      }
      if (ctx.isGroup && !ctx.threadId) {
        await sendMessage(ctx.env, ctx.target, 'В General переименовывать нечего. Откройте тему.')
        return true
      }
      const { dialog } = await getDialogForTarget(ctx.env, ctx.chatId, ctx.threadId ?? 0)
      const clean = title.replace(/\s+/g, ' ').trim().slice(0, 128)
      if (ctx.threadId) {
        try {
          await tgCall(ctx.env, 'editForumTopic', {
            chat_id: ctx.chatId,
            message_thread_id: ctx.threadId,
            name: clean,
          })
        } catch (e) {
          console.error('editForumTopic failed', e)
        }
      }
      const ok = await renameDialog(ctx.env, ctx.chatId, dialog.id, clean)
      await sendMessage(ctx.env, ctx.target, ok ? `✏️ Диалог теперь называется «${titleFrom(clean)}».` : 'Не удалось переименовать.')
      return true
    }

    case 'clear':
    case 'reset': {
      if (ctx.isGroup && !ctx.threadId) {
        await sendMessage(ctx.env, ctx.target, 'В General нечего очищать. Откройте тему.')
        return true
      }
      const { dialog } = await getDialogForTarget(ctx.env, ctx.chatId, ctx.threadId ?? 0)
      dialog.messages = []
      await saveDialog(ctx.env, ctx.chatId, dialog)
      await sendMessage(ctx.env, ctx.target, `🧹 Диалог «${dialog.title}» очищен. Модель и системный промпт остались.`)
      return true
    }

    case 'model':
      await showModels(ctx.env, ctx.target, await providerOf(ctx), 0, args.trim() || undefined)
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

    case 'stop':
    case 'cancel': {
      if (ctx.isGroup && !ctx.threadId) {
        await sendMessage(ctx.env, ctx.target, 'В General нечего останавливать. Откройте тему.')
        return true
      }
      const stub = ctx.env.RUNNER.get(ctx.env.RUNNER.idFromName(runnerKey(ctx.chatId, ctx.threadId)))
      const res = await stub.fetch('https://runner/cancel-all', { method: 'POST' })
      const body = (await res.json()) as { cancelled?: number }
      await sendMessage(
        ctx.env,
        ctx.target,
        body.cancelled ? '⏹ Останавливаю генерацию…' : 'Нечего останавливать.',
      )
      return true
    }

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
      await sendMessage(
        ctx.env,
        ctx.target,
        [
          `user_id: \`${ctx.userId}\``,
          `chat_id: \`${ctx.chatId}\``,
          `thread_id: \`${ctx.threadId ?? 0}\``,
        ].join('\n'),
      )
      return true

    case 'users':
    case 'pending':
    case 'add':
    case 'remove':
      await handleAdminCommand(ctx, command, args)
      return true

    default:
      await sendMessage(ctx.env, ctx.target, 'Не знаю такую команду. /help')
      return true
  }
}

/* ------------------------------ админ ------------------------------ */

async function handleAdminCommand(ctx: CommandContext, command: string, args: string): Promise<void> {
  if (!isAdmin(ctx.env, ctx.userId)) {
    await sendMessage(ctx.env, ctx.target, '🔒 Команда только для администратора бота.')
    return
  }

  const arg = args.trim()

  if (command === 'users') {
    const list = await listAccess(ctx.env, 'approved')
    if (list.length === 0) {
      await sendMessage(ctx.env, ctx.target, 'Пока никого, кроме вас. /pending — заявки.')
      return
    }
    const lines = list.map(
      (e, i) => `${i + 1}. ${e.username ? `@${e.username}` : e.firstName ?? '—'} · id ${e.userId}`,
    )
    await sendMessage(ctx.env, ctx.target, `👥 Доступ имеют ${list.length}:\n\n${lines.join('\n')}`)
    return
  }

  if (command === 'pending') {
    const list = await listAccess(ctx.env, 'pending')
    if (list.length === 0) {
      await sendMessage(ctx.env, ctx.target, 'Новых заявок нет.')
      return
    }
    for (const e of list.slice(0, 10)) {
      const who = e.username ? `@${e.username}` : e.firstName ?? '—'
      await sendMessage(
        ctx.env,
        ctx.target,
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
    if (list.length > 10) await sendMessage(ctx.env, ctx.target, `…и ещё ${list.length - 10}.`)
    return
  }

  if (command === 'add') {
    const id = Number(arg.replace(/\D/g, ''))
    if (!Number.isFinite(id) || id <= 0) {
      await sendMessage(ctx.env, ctx.target, 'Использование: /add <telegram user id>')
      return
    }
    await approveUser(ctx.env, id)
    await sendMessage(ctx.env, ctx.target, `✅ Доступ открыт для id ${id}.`)
    return
  }

  if (command === 'remove') {
    const id = Number(arg.replace(/\D/g, ''))
    if (!Number.isFinite(id) || id <= 0) {
      await sendMessage(ctx.env, ctx.target, 'Использование: /remove <telegram user id>')
      return
    }
    if (adminId(ctx.env) === id) {
      await sendMessage(ctx.env, ctx.target, 'Нельзя отозвать доступ у самого админа.')
      return
    }
    await removeUser(ctx.env, id)
    await sendMessage(ctx.env, ctx.target, `🚫 Доступ отозван у id ${id}.`)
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

export async function showChats(env: Env, target: SendTarget, editTo?: number): Promise<void> {
  const chatId = target.chatId
  const isGroup = chatId < 0
  const { items: all } = await listDialogs(env, chatId, target.threadId ?? 0)
  const items = isGroup ? all.filter((it) => it.meta.threadId > 0) : all

  if (items.length === 0) {
    await sendMessage(env, target, isGroup ? 'Тем пока нет. Создайте: /new <название>.' : 'Диалогов пока нет. Напишите сообщение или /new.', {
      keyboard: { inline_keyboard: [[{ text: isGroup ? '🆕 Новая тема' : '🆕 Новый диалог', callback_data: 'dg:new' }]] },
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

  // В группе переключение не нужно: диалог выбирается темой. Кнопки вели бы
  // в General, поэтому оставляем только создание темы.
  const rows: Array<Array<{ text: string; callback_data: string }>> = isGroup
    ? [[{ text: '🆕 Новая тема', callback_data: 'dg:new' }]]
    : items.slice(0, 10).map((it, i) => [
        {
          text: `${it.current ? '▶️ ' : `${i + 1}. `}${title(it).slice(0, 24)}`,
          callback_data: `dg:sw:${it.meta.id}`,
        },
      ])

  const text = isGroup
    ? [
        `🗂 Темы (${items.length})`,
        '',
        ...lines,
        '',
        'Один топик = один диалог. Откройте нужную тему в списке группы.',
        'Создать: /new <название>.',
      ].join('\n')
    : [
        `💬 Мои диалоги (${items.length})`,
        '',
        ...lines,
        '',
        'Переключиться — кнопкой или /switch <номер>.',
        'Удалить диалог: откройте его и /delete, либо кнопка ниже.',
      ].join('\n')

  if (!isGroup) {
    // кнопки удаления для не-текущих диалогов
    const delRow = items.slice(0, 5).map((it, i) => ({
      text: `🗑 ${i + 1}`,
      callback_data: `dg:del:${it.meta.id}`,
    }))
    if (delRow.length > 0) rows.push(delRow)
    rows.push([{ text: '🆕 Новый диалог', callback_data: 'dg:new' }])
  }

  if (editTo) await editMessage(env, target, editTo, text, { keyboard: { inline_keyboard: rows } })
  else await sendMessage(env, target, text, { keyboard: { inline_keyboard: rows } })
}

async function switchByArg(ctx: CommandContext, arg: string): Promise<void> {
  const { items } = await listDialogs(ctx.env, ctx.chatId, ctx.threadId)

  const byIndex = Number(arg)
  let target = Number.isFinite(byIndex) && byIndex > 0 ? items[byIndex - 1] : undefined
  if (!target) target = items.find((it) => it.meta.id === arg || shortId(it.meta.id) === arg)

  if (!target) {
    await sendMessage(ctx.env, ctx.target, `Диалог «${arg}» не найден. Список: /chats`)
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
  await showChats(env, { chatId }, messageId)
}

async function handleDelete(ctx: CommandContext, args: string): Promise<void> {
  if (ctx.isGroup && !ctx.threadId) {
    await sendMessage(ctx.env, ctx.target, 'В General нет диалога. Откройте тему, которую нужно удалить.')
    return
  }

  const { items } = await listDialogs(ctx.env, ctx.chatId, ctx.threadId ?? 0)

  // В группе «диалог» — это история темы. Саму тему не удаляем: только чистим
  // привязку, следующее сообщение создаст новый диалог.
  if (ctx.isGroup) {
    const { dialog } = await getDialogForTarget(ctx.env, ctx.chatId, ctx.threadId ?? 0)
    await deleteDialog(ctx.env, ctx.chatId, dialog.id)
    await sendMessage(ctx.env, ctx.target, `🗑 История диалога удалена. Тема осталась — следующее сообщение начнёт новый контекст.`)
    return
  }

  if (!args.trim()) {
    const { dialog } = await getDialogForTarget(ctx.env, ctx.chatId, 0)
    if (items.length <= 1) {
      await sendMessage(ctx.env, ctx.target, 'Это последний диалог. Очистить содержимое: /clear')
      return
    }
    await deleteDialog(ctx.env, ctx.chatId, dialog.id)
    await sendMessage(ctx.env, ctx.target, `🗑 Диалог «${dialog.title}» удалён.`)
    return
  }
  const n = Number(args.trim())
  const target = Number.isFinite(n) && n > 0 ? items[n - 1] : undefined
  if (!target) {
    await sendMessage(ctx.env, ctx.target, 'Не понял номер. Список: /chats')
    return
  }
  await deleteDialog(ctx.env, ctx.chatId, target.meta.id)
  await sendMessage(ctx.env, ctx.target, `🗑 Диалог «${target.dialog?.title ?? target.meta.title}» удалён.`)
}

/* ------------------------------ тексты ------------------------------ */

async function providerOf(ctx: CommandContext): Promise<string> {
  return (await loadUser(ctx.env, ctx.chatId)).provider
}

async function handleStatus(ctx: CommandContext): Promise<void> {
  const inGeneral = ctx.isGroup === true && !ctx.threadId
  const user = await loadUser(ctx.env, ctx.chatId)
  const dialog = inGeneral
    ? null
    : (await getDialogForTarget(ctx.env, ctx.chatId, ctx.threadId ?? 0)).dialog
  const items = inGeneral ? [] : (await listDialogs(ctx.env, ctx.chatId, ctx.threadId ?? 0)).items
  const def = getProviders(ctx.env)[user.provider]
  const envKey = def ? ctx.env[def.keyEnv] : undefined
  const kvKey = await hasStoredApiKey(ctx.env, user.provider)
  const admin = adminId(ctx.env)
  const limits = resolveLimits(ctx.env, user, isAdmin(ctx.env, ctx.userId))
  const chars = dialog ? dialog.messages.reduce((n, m) => n + m.content.length, 0) : 0

  const lines = [
    `Провайдер: ${def?.label ?? user.provider}`,
    `Модель: ${user.models[user.provider] ?? def?.defaultModel ?? '—'}${(await modelSupportsVision(ctx.env, user.provider, user.models[user.provider] ?? def?.defaultModel ?? '')) ? ' 🖼 (видит картинки)' : ' (только текст)'}`,
    dialog ? `Диалог: «${dialog.title}» (${items.length} всего)` : 'Диалог: — (General)',
    dialog ? `Системный промпт: ${dialog.system ? dialog.system.slice(0, 80) : '—'}` : 'Системный промпт: —',
    `Ключ: ${kvKey ? 'в KV (зашифрован)' : envKey ? 'в секретах воркера' : 'нет'}`,
    dialog ? `Контекст: ${dialog.messages.length} сообщений, ${chars} символов` : 'Контекст: —',
    dialog
      ? `Токены: ${dialog.usage.requests} запросов · вход ${dialog.usage.prompt} · выход ${dialog.usage.completion}`
      : 'Токены: —',
    dialog?.lastUsage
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
    dialog ? `Обновлён: ${new Date(dialog.updatedAt).toISOString()}` : '',
  ].filter(Boolean)

  await sendMessage(ctx.env, ctx.target, lines.join('\n'))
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

    await sendMessage(ctx.env, ctx.target, lines.join('\n'))
    return
  }

  if (knob.kind === 'none') {
    await sendMessage(ctx.env, ctx.target, `У модели ${model} нет уровней размышлений: ${knob.note ?? 'недоступно'}.`)
    return
  }

  const normalized = arg === 'on' || arg === 'вкл' ? 'medium' : arg === 'выкл' ? 'off' : arg
  if (!THINK_LEVELS.includes(normalized as ThinkLevel)) {
    await sendMessage(ctx.env, ctx.target, 'Использование: /think off | low | medium | high')
    return
  }

  user.thinking = normalized as ThinkLevel
  await saveUser(ctx.env, ctx.chatId, user)

  const note =
    normalized === 'off'
      ? '⚡ Размышления выключены — отвечаю быстрее.'
      : `🧠 Размышления: ${thinkLabel(provider, model, normalized as ThinkLevel)}.\nФайл с размышлениями придёт после ответа.`

  await sendMessage(ctx.env, ctx.target, note)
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
      ctx.target,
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
    await sendMessage(ctx.env, ctx.target, '🔒 Переключать доступ в интернет может только админ.')
    return
  }

  if (arg === 'on' || arg === 'вкл') {
    user.web = true
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.target, '🌐 Интернет включён: ищу и открываю ссылки.')
    return
  }
  if (arg === 'off' || arg === 'выкл') {
    user.web = false
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.target, '📵 Интернет выключен: отвечаю только по своим знаниям.')
    return
  }

  await sendMessage(ctx.env, ctx.target, 'Использование: /web on | /web off')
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
    await sendMessage(ctx.env, ctx.target, lines.join('\n'))
    return
  }

  if (!admin) {
    await sendMessage(ctx.env, ctx.target, '🔒 Переопределять возможности модели может только админ.')
    return
  }

  if (arg === 'on' || arg === 'вкл') {
    await setVisionOverride(ctx.env, provider, model, true)
    await sendMessage(ctx.env, ctx.target, `✅ Модель ${model} будет получать картинки.`)
    return
  }
  if (arg === 'off' || arg === 'выкл') {
    await setVisionOverride(ctx.env, provider, model, false)
    await sendMessage(ctx.env, ctx.target, `✅ Модель ${model} будет считаться текстовой.`)
    return
  }
  if (arg === 'auto' || arg === 'авто') {
    await setVisionOverride(ctx.env, provider, model, null)
    await sendMessage(ctx.env, ctx.target, '✅ Вернул автоматическое определение.')
    return
  }

  await sendMessage(ctx.env, ctx.target, 'Использование: /vision on | off | auto')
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
      ctx.target,
      `У модели ${model || '—'} нет управляемых размышлений: ${knob.note ?? 'недоступно'}.`,
    )
    return
  }

  if (knob.kind === 'effort') {
    await sendMessage(
      ctx.env,
      ctx.target,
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
      ctx.target,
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
    await sendMessage(ctx.env, ctx.target, '🔒 Менять бюджеты размышлений может только админ.')
    return
  }

  if (arg === 'reset') {
    user.thinkBudgets = {}
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.target, '✅ Бюджеты размышлений сброшены к значениям по умолчанию.')
    return
  }

  const [levelRaw, valueRaw] = arg.split(/\s+/)
  const level = levelRaw as 'low' | 'medium' | 'high'
  if (!['low', 'medium', 'high'].includes(level)) {
    await sendMessage(ctx.env, ctx.target, 'Использование: /thinkbudget low|medium|high <токены>')
    return
  }

  const value = Number((valueRaw ?? '').replace(/[^\d]/g, ''))
  if (!Number.isFinite(value) || value < 256) {
    await sendMessage(ctx.env, ctx.target, 'Использование: /thinkbudget low|medium|high <токены> (не меньше 256)')
    return
  }

  if (value > REASONING_BUDGET_MAX) {
    await sendMessage(
      ctx.env,
      ctx.target,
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

  await sendMessage(ctx.env, ctx.target, `✅ ${level}: ${formatNumber(value)} токенов на размышления.${note}`)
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
    await sendMessage(ctx.env, ctx.target, lines.join('\n'))
    return
  }

  if (!admin) {
    await sendMessage(
      ctx.env,
      ctx.target,
      `Менять ${label.toLowerCase()} может только админ. У вас ${formatNumber(current)} ${unit}.`,
    )
    return
  }

  const value = Number(arg.replace(/[^\d]/g, ''))
  if (!Number.isFinite(value) || value < 256) {
    await sendMessage(ctx.env, ctx.target, `Использование: /${kind} <число> (не меньше 256)`)
    return
  }

  if (value > ceiling) {
    await sendMessage(
      ctx.env,
      ctx.target,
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
    ctx.target,
    `✅ ${label}: ${formatNumber(value)} ${unit}.${extra}`,
  )
}

async function handleBig(ctx: CommandContext, args: string): Promise<void> {
  const admin = isAdmin(ctx.env, ctx.userId)
  if (!admin) {
    await sendMessage(ctx.env, ctx.target, '🔒 Команда только для администратора бота.')
    return
  }

  const user = await loadUser(ctx.env, ctx.chatId)
  const arg = args.trim().toLowerCase()

  if (!arg) {
    await sendMessage(
      ctx.env,
      ctx.target,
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
    await sendMessage(ctx.env, ctx.target, '✅ Большие ответы идут без вопросов.')
    return
  }
  if (arg === 'off' || arg === 'выкл') {
    user.big = false
    await saveUser(ctx.env, ctx.chatId, user)
    await sendMessage(ctx.env, ctx.target, '⚠️ Большие ответы снова требуют подтверждения.')
    return
  }

  await sendMessage(ctx.env, ctx.target, 'Использование: /big on | /big off')
}

async function handleContext(ctx: CommandContext): Promise<void> {
  const { dialog } = await getDialogForTarget(ctx.env, ctx.chatId, ctx.threadId ?? 0)
  if (dialog.messages.length === 0) {
    await sendMessage(ctx.env, ctx.target, `Диалог «${dialog.title}» пуст. Следующее сообщение начнёт его.`)
    return
  }
  const tail = dialog.messages
    .slice(-6)
    .map((m) => `${m.role === 'user' ? '👤' : '🤖'} ${m.content.replace(/\s+/g, ' ').slice(0, 120)}`)
    .join('\n')
  const chars = dialog.messages.reduce((n, m) => n + m.content.length, 0)
  await sendMessage(
    ctx.env,
    ctx.target,
    `«${dialog.title}»: ${dialog.messages.length} сообщений (${chars} символов).\n\n${tail}`,
  )
}

async function handleSystem(ctx: CommandContext, args: string): Promise<void> {
  const { dialog } = await getDialogForTarget(ctx.env, ctx.chatId, ctx.threadId ?? 0)
  const value = args.trim()

  if (!value) {
    await sendMessage(
      ctx.env,
      ctx.target,
      dialog.system
        ? `Системный промпт диалога «${dialog.title}»:\n\n${dialog.system}\n\nСбросить: /system -`
        : 'Системный промпт не задан. /system <текст> (действует только на текущий диалог)',
    )
    return
  }

  if (value === '-' || value.toLowerCase() === 'reset') {
    dialog.system = null
    await saveDialog(ctx.env, ctx.chatId, dialog)
    await sendMessage(ctx.env, ctx.target, 'Системный промпт сброшен.')
    return
  }

  dialog.system = value.slice(0, 4000)
  await saveDialog(ctx.env, ctx.chatId, dialog)
  await sendMessage(ctx.env, ctx.target, `✅ Системный промпт сохранён для диалога «${dialog.title}».`)
}

/* ------------------------------ провайдеры ------------------------------ */

async function showProviders(ctx: CommandContext): Promise<void> {
  const user = await loadUser(ctx.env, ctx.chatId)
  const providers = getProviders(ctx.env)
  const rows = Object.values(providers).map((p) => [
    { text: `${p.id === user.provider ? '✅ ' : ''}${p.label}`, callback_data: `pv:${p.id}` },
  ])
  await sendMessage(ctx.env, ctx.target, 'Выберите провайдера:', { keyboard: { inline_keyboard: rows } })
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
  target: SendTarget,
  provider: string,
  page: number,
  filter?: string,
  editTo?: number,
): Promise<void> {
  const chatId = target.chatId
  let all: string[]
  try {
    all = await loadModelIds(env, provider)
  } catch (e) {
    const hint = e instanceof Error && e.message === 'нет ключа' ? 'Сначала задайте ключ: /key <провайдер> <ключ>' : humanizeLlmError(e)
    await sendMessage(env, target, `Не удалось получить список моделей.\n${hint}`)
    return
  }

  const user = await loadUser(env, chatId)
  const def = getProviders(env)[provider]
  const filtered = filter
    ? all.filter((id) => id.toLowerCase().includes(filter.toLowerCase()))
    : all.filter(isChatModel)

  if (filtered.length === 0) {
    await sendMessage(env, target, `По фильтру «${filter}» ничего не найдено. Всего моделей: ${all.length}.`)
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
    await editMessage(env, target, editTo, text, { keyboard: { inline_keyboard: rows } })
  } else {
    await sendMessage(env, target, text, { keyboard: { inline_keyboard: rows } })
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
    await sendMessage(ctx.env, ctx.target, lines.join('\n'))
    return
  }

  const provider = rawProvider.toLowerCase()
  const def = providers[provider]
  if (!def) {
    await sendMessage(ctx.env, ctx.target, `Неизвестный провайдер. Доступны: ${Object.keys(providers).join(', ')}`)
    return
  }

  if (ctx.msg.chat.type !== 'private') {
    await sendMessage(ctx.env, ctx.target, 'Ключи принимаю только в личке — в группе сообщение видят все.')
    return
  }

  const value = rest.join(' ').trim()
  if (!value) {
    const key = await resolveApiKey(ctx.env, provider)
    await sendMessage(ctx.env, ctx.target, key ? `Ключ ${def.label}: ✅ ${maskKey(key)}` : `Ключ ${def.label} не задан. /key ${provider} <ключ>`)
    return
  }

  // сообщение с ключом удаляем сразу, до любых ответов
  await deleteMessage(ctx.env, ctx.target, ctx.msg.message_id)

  if (value === '-') {
    await deleteApiKey(ctx.env, provider)
    await sendMessage(ctx.env, ctx.target, `Ключ ${def.label} удалён из KV.`)
    return
  }

  if (value.length < 10 || /\s/.test(value)) {
    await sendMessage(ctx.env, ctx.target, 'Похоже на опечатку: ключ слишком короткий или содержит пробелы. Попробуйте ещё раз.')
    return
  }

  await saveApiKey(ctx.env, provider, value)
  await sendMessage(ctx.env, ctx.target, `🔐 Ключ ${def.label} сохранён (${maskKey(value)}) и зашифрован. Проверить: /ping ${provider}`)
}

/* ------------------------------ диагностика ------------------------------ */

async function handlePing(ctx: CommandContext, args: string): Promise<void> {
  const provider = (args.trim().toLowerCase() || (await providerOf(ctx)))
  const def = getProviders(ctx.env)[provider]
  if (!def) {
    await sendMessage(ctx.env, ctx.target, `Неизвестный провайдер. Доступны: ${Object.keys(getProviders(ctx.env)).join(', ')}`)
    return
  }
  const key = await resolveApiKey(ctx.env, provider)
  if (!key) {
    await sendMessage(ctx.env, ctx.target, `Ключ ${def.label} не задан: /key ${provider} <ключ>`)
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
    await sendMessage(ctx.env, ctx.target, `✅ ${def.label} · ${ms} мс · моделей: ${chat.length}${tail}`)
  } catch (e) {
    const ms = Date.now() - t0
    await sendMessage(ctx.env, ctx.target, `❌ ${def.label} · ${ms} мс\n${humanizeLlmError(e)}`)
  }
}

/* ------------------------------ выбор из кнопок ------------------------------ */

export async function applyProvider(env: Env, target: SendTarget, provider: string, messageId?: number): Promise<void> {
  const chatId = target.chatId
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
  if (messageId) await editMessage(env, target, messageId, text, { keyboard })
  else await sendMessage(env, target, text, { keyboard })
}

export async function applyModel(env: Env, target: SendTarget, provider: string, index: number, messageId?: number): Promise<void> {
  const chatId = target.chatId
  const ids = await getModelCache(env, provider)
  const model = ids?.[index]
  if (!model) {
    await sendMessage(env, target, 'Список моделей устарел. Откройте /model заново.')
    return
  }
  const user = await loadUser(env, chatId)
  user.provider = provider
  user.models[provider] = model
  await saveUser(env, chatId, user)

  const text = `✅ Модель: ${model}\nПровайдер: ${getProviders(env)[provider]?.label ?? provider}\n\nКонтекст сохранён. /new — новый диалог, /clear — очистить текущий.`
  if (messageId) await editMessage(env, target, messageId, text, { keyboard: { inline_keyboard: [] } })
  else await sendMessage(env, target, text)
}
