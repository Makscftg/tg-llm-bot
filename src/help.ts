import type { Env } from './types'
import { editMessage, sendMessage } from './tg'
import { getProviders } from './providers'
import { isAdmin } from './access'
import { getCurrentDialog } from './store'
import { thinkLabel, type ThinkLevel } from './reasoning'

/**
 * Справка по разделам. Вместо простыни из 26 команд — меню с кнопками:
 * /start короткий, /help открывает разделы.
 */

export type HelpSection =
  | 'dialogs'
  | 'model'
  | 'internet'
  | 'limits'
  | 'keys'
  | 'access'
  | 'misc'
  | 'all'
  | 'menu'

interface SectionDef {
  id: HelpSection
  title: string
  emoji: string
  admin?: boolean
  lines: string[]
}

const SECTIONS: SectionDef[] = [
  {
    id: 'dialogs',
    title: 'Диалоги',
    emoji: '💬',
    lines: [
      '`/new [название]` — новый диалог',
      '`/chats` — список и переключение',
      '`/last` — повторить последний ответ',
      '`/switch <номер>` — перейти к диалогу',
      '`/rename <название>` — переименовать текущий',
      '`/clear` — очистить сообщения',
      '`/delete [номер]` — удалить диалог',
      '`/context` — что сейчас в контексте',
    ],
  },
  {
    id: 'model',
    title: 'Модель',
    emoji: '🧠',
    lines: [
      '`/model [фильтр]` — выбрать модель',
      '`/provider` — сменить провайдера',
      '`/think off|low|medium|high` — размышления',
      '`/vision` — видит ли модель картинки',
      '`/system <текст>` — системный промпт диалога',
    ],
  },
  {
    id: 'internet',
    title: 'Интернет',
    emoji: '🌐',
    lines: [
      '`/web` — статус и лимит',
      '`/web on|off` — включить или выключить',
      '',
      'Модель сама ищет (`web_search`) и открывает страницы (`open_url`).',
      'Можно просто прислать ссылку.',
    ],
  },
  {
    id: 'limits',
    title: 'Лимиты',
    emoji: '⚙️',
    admin: true,
    lines: [
      '`/maxout [токены]` — потолок ответа',
      '`/maxctx [токены]` — сколько истории уходит в модель',
      '`/thinkbudget [уровень] [токены]` — бюджет размышлений',
      '`/big on|off` — большие ответы без подтверждения',
    ],
  },
  {
    id: 'keys',
    title: 'Ключи',
    emoji: '🔑',
    lines: [
      '`/key` — какие ключи заданы',
      '`/key <провайдер> <ключ>` — сохранить (сообщение удаляется)',
      '`/key <провайдер> -` — удалить',
      '`/ping [провайдер]` — проверить связь',
    ],
  },
  {
    id: 'access',
    title: 'Доступ',
    emoji: '👥',
    admin: true,
    lines: [
      '`/pending` — заявки с кнопками',
      '`/users` — кто имеет доступ',
      '`/add <id>` — выдать доступ',
      '`/remove <id>` — отозвать',
    ],
  },
  {
    id: 'misc',
    title: 'Прочее',
    emoji: '📎',
    lines: [
      '`/status` — подробные настройки',
      '`/whoami` — ваш Telegram ID',
      '`/help` — эта справка',
      '',
      '**Что бот понимает:**',
      '• текст и картинки',
      '• файлы PDF, TXT, MD, CSV, JSON',
      '• голосовые сообщения (расшифровка)',
      '',
      '**Не поддерживается:** DOCX, Excel, PowerPoint, архивы.',
    ],
  },
]

function availableSections(admin: boolean): SectionDef[] {
  return SECTIONS.filter((s) => admin || !s.admin)
}

function sectionKeyboard(sections: SectionDef[]): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  const rows: Array<Array<{ text: string; callback_data: string }>> = []
  for (let i = 0; i < sections.length; i += 2) {
    rows.push(
      sections.slice(i, i + 2).map((s) => ({
        text: `${s.emoji} ${s.title}`,
        callback_data: `hp:${s.id}`,
      })),
    )
  }
  return { inline_keyboard: rows }
}

const BACK = { inline_keyboard: [[{ text: '← Разделы', callback_data: 'hp:menu' }]] }

/** Короткая строка состояния для /start и /help. */
export async function statusLine(env: Env, chatId: number): Promise<string> {
  const { user, dialog } = await getCurrentDialog(env, chatId)
  const def = getProviders(env)[user.provider]
  const model = user.models[user.provider] ?? def?.defaultModel ?? '—'
  const web = user.web !== false ? 'вкл' : 'выкл'
  const think = thinkLabel(user.provider, model, (user.thinking ?? 'off') as ThinkLevel)
  const thinkShort = think.startsWith('нет')
    ? 'не поддерживаются'
    : think === 'выключены'
      ? 'off'
      : (user.thinking ?? 'off')

  return [
    `Модель: ${shortModel(model)}`,
    `Интернет: ${web}`,
    `Размышления: ${thinkShort}`,
    `Диалог: «${dialog.title}»`,
  ].join(' · ')
}

function shortModel(model: string): string {
  if (!model || model === '—') return '—'
  const tail = model.split('/').pop() ?? model
  return tail.length > 34 ? `${tail.slice(0, 34)}…` : tail
}

/** /start — не больше пяти строк и четыре кнопки. */
export async function showStart(env: Env, chatId: number): Promise<void> {
  const line = await statusLine(env, chatId)

  const rows = [
    [
      { text: '💬 Диалоги', callback_data: 'hp:dialogs' },
      { text: '🧠 Модель', callback_data: 'hp:model' },
    ],
    [
      { text: '📖 Все команды', callback_data: 'hp:all' },
      { text: '📎 Возможности', callback_data: 'hp:misc' },
    ],
  ]

  await sendMessage(
    env,
    chatId,
    ['🤖 **tg-llm-bot**', '', line, '', 'Напишите вопрос, пришлите фото, файл или голосовое.'].join('\n'),
    { keyboard: { inline_keyboard: rows } },
  )
}

/** /help — меню или конкретный раздел. */
export async function showHelp(
  env: Env,
  chatId: number,
  userId: number,
  section?: string,
  editTo?: number,
): Promise<void> {
  const admin = isAdmin(env, userId)
  const sections = availableSections(admin)

  if (section === 'all') {
    const text = [
      '📖 **Все команды**',
      '',
      ...sections.flatMap((s) => [`${s.emoji} **${s.title}**`, ...s.lines, '']),
      'Ключи хранятся зашифрованными, история — только рабочий контекст.',
    ].join('\n')

    await deliver(env, chatId, text, editTo, BACK)
    return
  }

  const found = section && section !== 'menu' ? sections.find((s) => s.id === section) : undefined
  if (found) {
    const text = [
      `${found.emoji} **${found.title}**`,
      '',
      ...found.lines,
      '',
      await statusLine(env, chatId),
    ].join('\n')

    await deliver(env, chatId, text, editTo, BACK)
    return
  }

  const text = ['📖 **Справка**', '', await statusLine(env, chatId), '', 'Выберите раздел:'].join('\n')
  await deliver(env, chatId, text, editTo, sectionKeyboard(sections))
}

async function deliver(
  env: Env,
  chatId: number,
  text: string,
  editTo: number | undefined,
  keyboard: unknown,
): Promise<void> {
  if (editTo) {
    const ok = await editMessage(env, chatId, editTo, text, { html: true, keyboard })
    if (ok) return
  }
  await sendMessage(env, chatId, text, { keyboard })
}
