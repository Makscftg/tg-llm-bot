export interface Env {
  /** D1: пользователи, диалоги, сообщения, расход токенов, доступ */
  DB: D1Database
  /** KV: кэш моделей, антиспам и эфемерные кэши; картинки (img:*) */
  STATE: KVNamespace

  TELEGRAM_BOT_TOKEN: string
  /** Переопределение для локального Bot API / тестов */
  TELEGRAM_API_BASE?: string

  /** Workers AI: расшифровка голоса */
  AI: Ai

  /** Очередь генерации: одна «комната» на чат */
  RUNNER: DurableObjectNamespace
  /** Пропускная способность провайдеров (1 запрос/сек у NVIDIA) */
  LIMITER: DurableObjectNamespace
  WEBHOOK_SECRET: string
  MASTER_KEY?: string

  ALLOWED_USERS?: string
  /** Явный админ: числовой Telegram ID (приоритет) */
  ADMIN_USER_ID?: string
  /** Фолбэк, если ID неизвестен: @username без @ */
  ADMIN_USERNAME?: string
  DEFAULT_PROVIDER?: string
  LLM_TIMEOUT_MS?: string
  /** Часовой пояс для меток времени в промпте (IANA, напр. Europe/Moscow) */
  BOT_TZ?: string

  GOOGLE_CSE_KEY?: string
  GOOGLE_CSE_CX?: string

  PACKET_API_KEY?: string
  PACKET_BASE_URL?: string
  PACKET_DEFAULT_MODEL?: string
  NVIDIA_API_KEY?: string
  NVIDIA_BASE_URL?: string
  NVIDIA_DEFAULT_MODEL?: string
}

/* ---------- Telegram: только то, что реально используется ---------- */

export interface TgUser {
  id: number
  is_bot?: boolean
  first_name?: string
  username?: string
}

export interface TgChat {
  id: number
  type: 'private' | 'group' | 'supergroup' | 'channel'
  title?: string
  /** Форум-супергруппа с включёнными темами */
  is_forum?: boolean
}

export interface TgPhotoSize {
  file_id: string
  file_unique_id: string
  width: number
  height: number
  file_size?: number
}

export interface TgDocument {
  file_id: string
  file_unique_id: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

export interface TgVoice {
  file_id: string
  file_unique_id: string
  duration: number
  mime_type?: string
  file_size?: number
}

export interface TgMessage {
  message_id: number
  from?: TgUser
  chat: TgChat
  date: number
  text?: string
  caption?: string
  /** id темы форум-супергруппы; у General обычно отсутствует */
  message_thread_id?: number
  is_topic_message?: boolean
  photo?: TgPhotoSize[]
  document?: TgDocument
  voice?: TgVoice
  audio?: TgVoice & { title?: string; performer?: string }
  /** Сервисные сообщения форума — обрабатывать не нужно */
  forum_topic_created?: { name: string }
  forum_topic_closed?: Record<string, never>
  forum_topic_edited?: { name?: string }
  forum_topic_reopened?: Record<string, never>
  pinned_message?: TgMessage
}

export interface TgCallbackQuery {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}

export interface TgUpdate {
  update_id: number
  message?: TgMessage
  callback_query?: TgCallbackQuery
}

/* ---------- Состояние чата ---------- */

export type Role = 'user' | 'assistant'

export interface ChatMsg {
  /** id строки в messages (D1). Заполняется при чтении; у нового сообщения нет. */
  id?: number
  role: Role
  content: string
  /** Технический ключ сортировки: время сохранения записи в диалог */
  ts: number
  /** Реальное время отправки вопроса пользователем (для ответов не задаётся) */
  sentAt?: number
  /** id картинок в KV (img:<chat>:<id>) — сами данные в диалоге не хранятся */
  images?: string[]
}

export interface UsageTotals {
  prompt: number
  completion: number
  requests: number
  /** Суммарно кэшированных входных токенов (может отсутствовать в старых записях) */
  cached?: number
}

/** Уровень «размышлений» модели */
export type ThinkLevel = 'off' | 'low' | 'medium' | 'high'

/** Настройки пользователя, общие для всех его диалогов. */
export interface UserState {
  provider: string
  /**
   * Выбранная модель для каждого провайдера: provider → model id.
   * Разделение провайдера и модели: переключение провайдера не сбрасывает
   * выбор модели у остальных.
   */
  models: Record<string, string>
  /** id текущего диалога */
  current: string | null
  /** Уровень «размышлений» модели */
  thinking?: ThinkLevel
  /** Потолок токенов в ответе (админ может поднять до 200 000) */
  maxOut?: number
  /** Сколько токенов истории уходит во вход */
  maxCtx?: number
  /** Разрешить большие ответы без подтверждения (/big on) */
  big?: boolean
  /** Доступ к интернету: поиск и открытие страниц */
  web?: boolean
  /** Бюджет «размышлений» по уровням, если задан вручную (админ) */
  thinkBudgets?: Partial<Record<'low' | 'medium' | 'high', number>>
  /** Список диалогов (краткие карточки), новые сверху */
  dialogs: DialogMeta[]
  /** Дедуп повторных апдейтов Telegram */
  lastUpdateId?: number
  createdAt: number
  updatedAt: number
}

export interface DialogMeta {
  id: string
  title: string
  /** id темы форум-группы; 0 — личный чат или General */
  threadId: number
  createdAt: number
}

/** Один диалог = одна ветка контекста со своей историей и системным промптом. */
export interface Dialog {
  id: string
  title: string
  /** id темы форум-группы; 0 — личка */
  threadId?: number
  system: string | null
  /** Рабочий контекст (последние сообщения), не архив переписки */
  messages: ChatMsg[]
  usage: UsageTotals
  lastUsage?: { prompt: number; completion: number; at: number; cached?: number }
  /**
   * Окно последних обработанных update_id.
   * Именно окно, а не «максимальный id»: Telegram может переотправить
   * старый апдейт, а сравнивать по максимуму нельзя — id не монотонны
   * между ботами и перезапусками.
   */
  recentUpdateIds?: number[]
  createdAt: number
  updatedAt: number
}

/* ---------- LLM ---------- */

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ToolSpec {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export type ApiMessage =
  | { role: 'system' | 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ChatResult {
  text: string
  toolCalls: ToolCall[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_tokens_details?: { cached_tokens?: number }
  }
  /** stop — норма, length — упёрлись в max_tokens */
  finishReason?: string
  /** reasoning_content — «размышления», в диалог не попадают */
  reasoning?: string
}
