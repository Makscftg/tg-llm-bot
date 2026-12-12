import type { ApiMessage, ChatMsg, ChatResult, ContentPart, Env, ThinkLevel, ToolCall } from './types'
import { targetOf, type SendTarget } from './target'
import { loadDialog, loadImage, resolveApiKey, saveDialog, titleFrom } from './db'
import { getProviders } from './providers'
import { streamChat, completeChat, humanizeLlmError, LlmError } from './llm'
import {
  deleteMessage,
  editMessage,
  normalizeImageDataUrl,
  sendMessage,
  sendPlain,
  sendTyping,
  sendDocument,
} from './tg'
import { planDelivery, fileSafe, timestamp, humanSize, SINGLE_LIMIT } from './deliver'
import { reasoningParams, type ThinkBudgets } from './reasoning'
import { charsForTokens } from './limits'
import { findSkill, toolSpecs, WEB_SYSTEM_HINT } from './skills'
import { limiterInterval } from './limiter'
import { currentPrefix, historyPrefix, timeHint } from './timefmt'

/**
 * Один сегмент — один запрос к модели. Сегменты нужны по двум причинам:
 *  - бесплатный план даёт 50 внешних подзапросов на вызов, поэтому нельзя
 *    бесконечно править сообщение в одном вызове;
 *  - DO-alarm ограничен 15 минутами, а ответ на 200К токенов идёт ~25 минут.
 * После каждого сегмента ставим новый alarm и продолжаем с того же места.
 */
const SEGMENT_TOKENS = 8_192
const PREVIEW_EVERY_MS = 4_000
/** Не больше стольких правок одного сообщения за раунд */
const MAX_PREVIEW_EDITS = 6
const REASONING_EVERY_MS = 5_000
const MAX_REASONING_EDITS = 4
/**
 * Бесплатный план: 50 ВНЕШНИХ подзапросов на invocation. Каждый send/edit
 * в Telegram — отдельный подзапрос, поэтому «печатает…» и превью делят
 * общий бюджет. Иначе длинный ответ с размышлениями и поиском съедает
 * лимит ещё до финальной доставки, и пользователь не получает ответ.
 */
const MAX_UI_CALLS_PER_ALARM = 18
const MAX_TOOL_ROUNDS = 5
const MAX_TOOL_CALLS_PER_TURN = 6
/** Сколько раз пробуем доставить уже готовый ответ (каждый раз — новый alarm) */
const MAX_DELIVERY_ATTEMPTS = 5

function mergeUsage(
  a: ChatResult['usage'],
  b: ChatResult['usage'],
): ChatResult['usage'] {
  return {
    prompt_tokens: (a?.prompt_tokens ?? 0) + (b?.prompt_tokens ?? 0),
    completion_tokens: (a?.completion_tokens ?? 0) + (b?.completion_tokens ?? 0),
    total_tokens: (a?.total_tokens ?? 0) + (b?.total_tokens ?? 0),
    prompt_tokens_details: {
      cached_tokens:
        (a?.prompt_tokens_details?.cached_tokens ?? 0) +
        (b?.prompt_tokens_details?.cached_tokens ?? 0),
    },
  }
}
/** Сколько последних сообщений с картинками передавать повторно */
const MAX_IMAGE_MESSAGES = 2
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

class CancelledSignal extends Error {
  constructor() {
    super('cancelled')
  }
}

const CONTINUE_PROMPT =
  'Продолжи ответ ровно с того места, где он оборвался. Не повторяй уже написанное, не начинай заново, не добавляй вступлений. Просто продолжи текст.'

export type JobStatus =
  | 'queued'
  | 'awaiting'
  | 'running'
  | 'delivering'
  | 'done'
  | 'cancelled'
  | 'failed'

export interface Job {
  id: string
  chatId: number
  /** id темы форум-группы; undefined — личка или General */
  threadId?: number
  userId: number
  updateId: number
  dialogId: string
  text: string
  /** Реальное время отправки вопроса (unix ms), из msg.date Telegram */
  sentAt?: number
  /** Картинки текущего сообщения (id в KV) */
  images?: string[]
  /** Снимок истории диалога на момент постановки в очередь */
  history: ChatMsg[]
  /** Ручные бюджеты размышлений (админ) */
  thinkBudgets?: ThinkBudgets
  /** Доступ к интернету (поиск и страницы) */
  web?: boolean
  provider: string
  model: string
  think: ThinkLevel
  maxOut: number
  maxCtx: number
  status: JobStatus
  createdAt: number
  textSoFar: string
  reasoning: string
  outTokens: number
  promptTokens: number
  cachedTokens: number
  segments: number
  previewId?: number
  reasoningId?: number
  /** Сообщение с подтверждением большого ответа */
  confirmId?: number
  needsConfirm?: boolean
  finishReason?: string
  error?: string
  /** Сколько внешних UI-вызовов Telegram сделано в текущем alarm */
  uiCalls: number
  /** Попытки доставки готового ответа (каждая — отдельный alarm) */
  deliveryAttempts?: number
  /** Ответ уже доставлен — повторно не отправляем */
  deliveryDone?: boolean
  /** Повторы сегмента после исчерпания подзапросов */
  retries?: number
  /** Попытки отправить сообщение об ошибке */
  failureAttempts?: number
}

export interface EnqueueInput {
  chatId: number
  /** id темы форум-группы; undefined — личка или General */
  threadId?: number
  userId: number
  updateId: number
  dialogId: string
  text: string
  /** Реальное время отправки вопроса (unix ms), из msg.date Telegram */
  sentAt?: number
  /** Картинки текущего сообщения (id в KV) */
  images?: string[]
  /** Снимок истории диалога на момент постановки в очередь */
  history: ChatMsg[]
  /** Ручные бюджеты размышлений (админ) */
  thinkBudgets?: ThinkBudgets
  /** Доступ к интернету (поиск и страницы) */
  web?: boolean
  provider: string
  model: string
  think: ThinkLevel
  maxOut: number
  maxCtx: number
  needsConfirm: boolean
}

const KEY_JOBS = 'jobs'
/** Окно обработанных update_id — атомарно, внутри DO */
const KEY_RECENT = 'recent'
const RECENT_MAX = 50
const MAX_QUEUE = 8

export class ChatRunner {
  /** Отмены, пришедшие во время сегмента (между await'ами) */
  private cancelled = new Set<string>()

  constructor(
    private state: DurableObjectState,
    private env: Env,
  ) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)

    if (url.pathname === '/enqueue') {
      const input = (await req.json()) as EnqueueInput
      return Response.json(await this.enqueue(input))
    }

    if (url.pathname === '/cancel') {
      const { jobId } = (await req.json()) as { jobId: string }
      this.cancelled.add(jobId)
      await this.state.storage.put(`cancel:${jobId}`, true)
      return Response.json({ ok: true })
    }

    if (url.pathname === '/cancel-all') {
      const jobs = (await this.state.storage.get<Job[]>(KEY_JOBS)) ?? []
      let cancelled = 0
      for (const job of jobs) {
        if (job.status === 'done' || job.status === 'cancelled') continue
        this.cancelled.add(job.id)
        await this.state.storage.put(`cancel:${job.id}`, true)
        cancelled++
      }
      if (cancelled > 0) await this.state.storage.setAlarm(Date.now())
      return Response.json({ ok: true, cancelled })
    }

    if (url.pathname === '/confirm') {
      const { jobId, always } = (await req.json()) as { jobId: string; always?: boolean }
      const jobs = (await this.state.storage.get<Job[]>(KEY_JOBS)) ?? []
      const job = jobs.find((j) => j.id === jobId)
      if (job && job.status === 'awaiting') {
        job.status = 'queued'
        job.needsConfirm = false
        if (always) {
          // флаг «всегда» ставит вызывающая сторона в user state
        }
        await this.state.storage.put(KEY_JOBS, jobs)
        await this.state.storage.setAlarm(Date.now())
        return Response.json({ ok: true })
      }
      return Response.json({ ok: false }, { status: 404 })
    }

    if (url.pathname === '/status') {
      const jobs = (await this.state.storage.get<Job[]>(KEY_JOBS)) ?? []
      return Response.json({
        queue: jobs.map((j) => ({ id: j.id, status: j.status, chars: j.textSoFar.length })),
      })
    }

    return new Response('not found', { status: 404 })
  }

  /* ------------------------------ очередь ------------------------------ */

  private async enqueue(input: EnqueueInput): Promise<{ ok: boolean; jobId?: string; duplicate?: boolean }> {
    let result: { ok: boolean; jobId?: string; duplicate?: boolean } = { ok: false }
    let droppedJobs: Job[] = []

    const job: Job = {
      id: `j${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`,
      chatId: input.chatId,
      threadId: input.threadId,
      userId: input.userId,
      updateId: input.updateId,
      dialogId: input.dialogId,
      text: input.text,
      sentAt: input.sentAt,
      images: input.images,
      history: input.history,
      web: input.web,
      thinkBudgets: input.thinkBudgets,
      provider: input.provider,
      model: input.model,
      think: input.think,
      maxOut: input.maxOut,
      maxCtx: input.maxCtx,
      status: input.needsConfirm ? 'awaiting' : 'queued',
      createdAt: Date.now(),
      textSoFar: '',
      reasoning: '',
      outTokens: 0,
      promptTokens: 0,
      cachedTokens: 0,
      segments: 0,
      needsConfirm: input.needsConfirm,
      uiCalls: 0,
    }

    // Транзакция: иначе новый апдейт теряется на фоне работающего alarm.
    // Дедуп по окну id здесь, а не в KV: повтор приходит раньше, чем
    // завершится первая генерация, и KV этот момент не поймает.
    await this.state.storage.transaction(async (txn) => {
      const stored = (await txn.get<Job[]>(KEY_JOBS)) ?? []
      const recent = (await txn.get<number[]>(KEY_RECENT)) ?? []

      if (recent.includes(input.updateId) || stored.some((j) => j.updateId === input.updateId)) {
        result = { ok: true, duplicate: true }
        return
      }

      // Новое сообщение снимает неподтверждённую задачу: пользователь явно
      // передумал ждать и задал другой вопрос. Иначе очередь стоит вечно.
      const dropped = stored.filter((j) => j.status === 'awaiting')
      droppedJobs = dropped
      for (const stale of dropped) await txn.delete(`cancel:${stale.id}`)

      const jobs = stored.filter((j) => j.status !== 'awaiting')
      const active = jobs.filter((j) => j.status !== 'done')

      if (active.length >= MAX_QUEUE) {
        result = { ok: false }
        return
      }

      jobs.push(job)
      await txn.put(KEY_JOBS, jobs.slice(-MAX_QUEUE))
      await txn.put(KEY_RECENT, [...recent, input.updateId].slice(-RECENT_MAX))
      result = { ok: true, jobId: job.id }
    })

    if (!result.ok || result.duplicate) return result

    for (const stale of droppedJobs) {
      if (stale.confirmId) await deleteMessage(this.env, stale.chatId, stale.confirmId)
    }

    if (job.status === 'awaiting') {
      await this.sendConfirmPrompt(job)
      await this.upsertJob(job)
    } else {
      await this.state.storage.setAlarm(Date.now())
    }

    return result
  }

  private async sendConfirmPrompt(job: Job): Promise<void> {
    const minutes = Math.max(1, Math.round((job.maxOut / 152 / 60) * 10) / 10)
    const keyboard = {
      inline_keyboard: [
        [
          { text: '🚀 Продолжить', callback_data: `bg:once:${job.id}` },
          { text: '✅ Всегда (включить /big)', callback_data: `bg:always:${job.id}` },
        ],
        [{ text: '✖️ Отменить', callback_data: `cn:${job.id}` }],
      ],
    }
    job.confirmId =
      (await sendPlain(
        this.env,
        targetOf(job.chatId, job.threadId),
        [
          `⚠️ Ответ может быть очень длинным: до ${job.maxOut.toLocaleString('ru-RU')} токенов,`,
          `это примерно ${minutes} мин генерации и дороже обычного.`,
          '',
          'Продолжить? Или включите /big on, чтобы такие ответы шли без вопросов.',
        ].join('\n'),
        { keyboard },
      )) ?? undefined
  }

  /* ------------------------------ alarm ------------------------------ */

  async alarm(): Promise<void> {
    const jobs = await this.readJobs()
    if (jobs.length === 0) return

    const job = jobs[0]!
    if (job.status === 'awaiting') return

    if (job.status === 'done') {
      await this.dropJob(job)
      return
    }

    if (job.status === 'failed') {
      await this.deliverFailure(job)
      return
    }

    // Ответ уже сгенерирован, но доставка не удалась (например, кончились
    // внешние подзапросы). Повторяем доставку в новом alarm с чистым лимитом.
    if (job.status === 'delivering') {
      if (job.deliveryDone) {
        // Ответ уже ушёл; остались только побочные сообщения, которые
        // можно безопасно пропустить.
        await this.dropJob(job)
        return
      }
      try {
        await this.attemptDelivery(job)
      } catch (e) {
        console.error('delivery failed', e)
        job.deliveryAttempts = (job.deliveryAttempts ?? 0) + 1
        if (job.deliveryAttempts < MAX_DELIVERY_ATTEMPTS) {
          await this.upsertJob(job)
          await this.state.storage.setAlarm(Date.now() + 2_000)
        } else {
          job.status = 'failed'
          job.error = '⚠️ Не удалось доставить ответ в Telegram. Попробуйте отправить запрос ещё раз.'
          job.failureAttempts = 0
          await this.upsertJob(job)
          await this.state.storage.setAlarm(Date.now() + 2_000)
        }
      }
      return
    }

    if (await this.isCancelled(job)) {
      await this.finishCancelled(job)
      return
    }

    // Новый alarm — новый лимит внешних подзапросов.
    job.uiCalls = 0
    job.status = 'running'
    await this.upsertJob(job)

    // «Печатает…» живёт ~5 с и сбрасывается любой отправкой бота. При
    // включённых размышлениях счётчик и так показывает активность, поэтому
    // шлём его только когда превью ещё нет, и не больше трёх раз.
    const stopTyping = job.think === 'off' ? this.startTyping(targetOf(job.chatId, job.threadId)) : () => {}

    try {
      const res = await this.runSegment(job)
      if (res.more) {
        await this.upsertJob(job)
        await this.state.storage.setAlarm(Date.now() + 300)
        return
      }
      stopTyping()
      await this.complete(job)
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError' && job.textSoFar.length > 0) {
        // поток оборвали по таймауту — отдаём то, что успели
        await this.complete(job)
        return
      }
      if (e instanceof CancelledSignal) {
        await this.finishCancelled(job)
        return
      }
      console.error('runner segment failed', e)

      const tooMany = e instanceof Error && /too many subrequests/i.test(e.message)
      if (tooMany && (job.retries ?? 0) < 2) {
        job.retries = (job.retries ?? 0) + 1
        // Текст уже есть — не теряем его и доставляем в новом alarm.
        // Текста нет — повторяем сегмент, у нового invocation свежий лимит.
        job.status = job.textSoFar.trim() ? 'delivering' : 'queued'
        job.deliveryAttempts = 0
        await this.upsertJob(job)
        await this.state.storage.setAlarm(Date.now() + 1_000)
        return
      }

      // Ошибку отправляем в новом alarm: текущий мог исчерпать подзапросы,
      // и тогда sendMessage молча падал — пользователь не видел вообще ничего.
      job.status = 'failed'
      job.error = humanizeLlmError(e)
      job.failureAttempts = 0
      await this.upsertJob(job)
      await this.state.storage.setAlarm(Date.now() + 1_000)
    } finally {
      stopTyping()
    }
  }

  /** Отправка ошибки в отдельном alarm, чтобы у неё был бюджет подзапросов. */
  private async deliverFailure(job: Job): Promise<void> {
    job.failureAttempts = (job.failureAttempts ?? 0) + 1
    const id = await sendMessage(this.env, targetOf(job.chatId, job.threadId), job.error || '⚠️ Не удалось получить ответ.')
    if (!id && job.failureAttempts < 3) {
      await this.upsertJob(job)
      await this.state.storage.setAlarm(Date.now() + 2_000)
      return
    }
    await this.dropJob(job)
  }

  private startTyping(target: SendTarget): () => void {
    let active = true
    let sent = 0
    const loop = async () => {
      while (active && sent < 3) {
        await sendTyping(this.env, target)
        sent++
        for (let i = 0; i < 40 && active; i++) await sleep(250)
      }
    }
    void loop().catch(() => {})
    return () => {
      active = false
    }
  }

  private async readJobs(): Promise<Job[]> {
    return (await this.state.storage.get<Job[]>(KEY_JOBS)) ?? []
  }

  /** Возвращает true, если после записи в очереди ещё есть работа */
  private async upsertJob(job: Job): Promise<void> {
    await this.state.storage.transaction(async (txn) => {
      const jobs = (await txn.get<Job[]>(KEY_JOBS)) ?? []
      const i = jobs.findIndex((j) => j.id === job.id)
      if (i >= 0) jobs[i] = job
      else jobs.push(job)
      await txn.put(KEY_JOBS, jobs.slice(-MAX_QUEUE))
    })
  }

  private async dropJob(job: Job): Promise<void> {
    let left = 0
    await this.state.storage.transaction(async (txn) => {
      const jobs = ((await txn.get<Job[]>(KEY_JOBS)) ?? []).filter((j) => j.id !== job.id)
      left = jobs.length
      await txn.put(KEY_JOBS, jobs)
    })
    await this.state.storage.delete(`cancel:${job.id}`)
    if (left > 0) await this.state.storage.setAlarm(Date.now() + 100)
  }

  private async isCancelled(job: Job): Promise<boolean> {
    if (this.cancelled.has(job.id)) return true
    const flag = await this.state.storage.get(`cancel:${job.id}`)
    return flag === true
  }

  /* ------------------------------ сегмент ------------------------------ */

  private async runSegment(job: Job): Promise<{ more: boolean }> {
    const providers = getProviders(this.env)
    const def = providers[job.provider]
    if (!def) throw new Error(`провайдер ${job.provider} не настроен`)

    const apiKey = await resolveApiKey(this.env, job.provider)
    if (!apiKey) throw new Error(`ключ ${def.label} не задан: /key ${job.provider} <ключ>`)

    const dialog = await loadDialog(this.env, job.chatId, job.dialogId)
    const system = dialog?.system ?? null

    const remaining = job.maxOut - job.outTokens
    if (remaining <= 0) return { more: false }

    const segmentTokens = Math.min(SEGMENT_TOKENS, remaining)
    const extraBody = reasoningParams(job.provider, job.model, {
      level: job.think,
      maxOut: job.maxOut,
      budgets: job.thinkBudgets,
    })

    const toolsAvailable = job.web === true && toolSpecs().length > 0
    if (toolsAvailable) {
      const before = job.textSoFar
      const res = await this.runToolLoop(job, def.baseUrl, apiKey, system, segmentTokens, extraBody)
      this.addUsage(job, res)
      // стрим уже писал в job.textSoFar: не складываем ответ дважды
      job.textSoFar = (before + res.text).trimEnd()
      job.finishReason = res.finishReason
      return { more: false }
    }

    await this.throttle(job)

    // Страховка от «зависшего» потока: без данных дольше 3 минут — обрываем
    const controller = new AbortController()
    const segmentTimeout = Math.max(30_000, Number(this.env.LLM_TIMEOUT_MS || 180_000))
    const streamTimer = setTimeout(() => controller.abort(), segmentTimeout)
    const base = job.textSoFar

    let result: ChatResult
    try {
      result = await this.streamWithRetry({
        baseUrl: def.baseUrl,
        apiKey,
        model: job.model,
        messages: await this.buildMessages(job, system),
        maxTokens: segmentTokens,
        extraBody,
        signal: controller.signal,
        ...this.streamHandlers(job, base),
      })
    } finally {
      clearTimeout(streamTimer)
    }

    this.appendReasoning(job, result.reasoning ?? '')
    job.textSoFar = (base + result.text).trimEnd()
    job.finishReason = result.finishReason
    job.segments++
    this.addUsage(job, result)

    if (await this.isCancelled(job)) return { more: false }

    const more = result.finishReason === 'length' && job.outTokens < job.maxOut
    if (more) await this.upsertJob(job)

    return { more }
  }

  /**
   * Цикл «модель → инструменты → модель» — со стримингом.
   *
   * Раньше здесь был только completeChat (без стрима), из-за чего при
   * включённом интернете пропадали и стриминг, и размышления. Теперь каждый
   * раунд стримится, а reasoning собирается в общий файл.
   *
   * Оговорка про packet.ai: у него stream + tools иногда возвращает пустой
   * content без tool_calls. Такой раунд повторяем без стрима.
   */
  private async runToolLoop(
    job: Job,
    baseUrl: string,
    apiKey: string,
    system: string | null,
    maxTokens: number,
    extraBody: Record<string, unknown>,
  ): Promise<ChatResult> {
    const messages = await this.buildMessages(job, system)
    const tools = toolSpecs()
    const base = job.textSoFar

    let usage: ChatResult['usage']
    let finishReason: string | undefined
    let calls = 0

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (this.cancelled.has(job.id)) throw new CancelledSignal()

      await this.throttle(job)

      const controller = new AbortController()
      const segmentTimeout = Math.max(30_000, Number(this.env.LLM_TIMEOUT_MS || 180_000))
      const timer = setTimeout(() => controller.abort(), segmentTimeout)

      let res: ChatResult
      try {
        res = await this.streamWithRetry({
          baseUrl,
          apiKey,
          model: job.model,
          messages,
          tools,
          maxTokens,
          extraBody,
          signal: controller.signal,
          ...this.streamHandlers(job, base),
        })
      } finally {
        clearTimeout(timer)
      }

      // packet.ai: stream + tools иногда теряет и текст, и вызовы.
      // Повторяем без инструментов, но ВСЁ ЕЩЁ стримом — иначе на длинных
      // файлах пользователь терял и стриминг, и размышления.
      if (!res.text && res.toolCalls.length === 0 && res.finishReason !== 'length') {
        try {
          res = await streamChat({
            baseUrl,
            apiKey,
            model: job.model,
            messages,
            maxTokens,
            extraBody,
            ...this.streamHandlers(job, base),
          })
        } catch {
          res = await completeChat({
            baseUrl,
            apiKey,
            model: job.model,
            messages,
            maxTokens,
            extraBody,
          })
        }
      }

      this.appendReasoning(job, res.reasoning ?? '')

      if (res.usage) usage = mergeUsage(usage, res.usage)
      if (res.finishReason) finishReason = res.finishReason

      if (res.toolCalls.length === 0) {
        return { text: res.text, toolCalls: [], usage, finishReason }
      }

      // промежуточный текст отбрасываем: это преамбула «сейчас поищу»
      job.textSoFar = base
      const status = this.toolStatus(res.toolCalls)
      if (this.canUi(job)) {
        this.spendUi(job)
        if (job.previewId) {
          await editMessage(this.env, targetOf(job.chatId, job.threadId), job.previewId, status, { plain: true })
        } else {
          // без превью пользователь не должен сидеть в тишине
          job.previewId = (await sendPlain(this.env, targetOf(job.chatId, job.threadId), status)) ?? undefined
        }
      }

      messages.push({ role: 'assistant', content: res.text || null, tool_calls: res.toolCalls })

      for (const call of res.toolCalls) {
        calls++
        const skill = findSkill(call.function.name)
        let output: string

        if (calls > MAX_TOOL_CALLS_PER_TURN) {
          output = 'Лимит вызовов инструментов на один ответ исчерпан. Отвечай по тому, что уже есть.'
        } else if (!skill) {
          output = `Инструмент ${call.function.name} не поддерживается.`
        } else {
          try {
            const args = call.function.arguments
              ? (JSON.parse(call.function.arguments) as Record<string, unknown>)
              : {}
            output = await skill.run(args, { env: this.env, chatId: job.chatId, userId: job.userId })
          } catch (e) {
            output = `Ошибка инструмента ${call.function.name}: ${(e as Error).message}`
          }
        }

        messages.push({ role: 'tool', tool_call_id: call.id, content: output.slice(0, 8000) })
      }
    }

    return {
      text: '⚠️ Не удалось собрать ответ: слишком много шагов с инструментами. Попробуйте переформулировать.',
      toolCalls: [],
      usage,
      finishReason,
    }
  }

  /**
   * Стрим с аварийным повтором для 5xx провайдера.
   *
   * packet.ai иногда отвечает 502 после ~2 минут генерации — особенно когда
   * включены tools и большой бюджет размышлений. Повторяем без tools и с
   * выключенными размышлениями: модель уже получила результаты инструментов
   * в messages и может ответить по ним быстро. Если и это не вышло — последняя
   * попытка без стрима, чтобы не терять весь ход.
   */
  private async streamWithRetry(opts: Parameters<typeof streamChat>[0]): Promise<ChatResult> {
    try {
      return await streamChat(opts)
    } catch (e) {
      if (!(e instanceof LlmError) || e.status < 500) throw e

      console.error('llm stream failed, retry without tools/thinking', e.status, e.message)
      const retry: Parameters<typeof streamChat>[0] = {
        ...opts,
        tools: undefined,
        extraBody: this.quietExtraBody(opts.extraBody),
      }

      try {
        return await streamChat(retry)
      } catch (e2) {
        if (!(e2 instanceof LlmError) || e2.status < 500) throw e2
        return await completeChat({
          baseUrl: retry.baseUrl,
          apiKey: retry.apiKey,
          model: retry.model,
          messages: retry.messages,
          maxTokens: retry.maxTokens,
          temperature: retry.temperature,
          signal: retry.signal,
          extraBody: retry.extraBody,
        })
      }
    }
  }

  /** Убирает размышления из тела запроса для аварийного повтора. */
  private quietExtraBody(extra?: Record<string, unknown>): Record<string, unknown> | undefined {
    if (!extra) return undefined
    const body = { ...extra }
    const kwargs = body.chat_template_kwargs
    if (kwargs && typeof kwargs === 'object') {
      body.chat_template_kwargs = { ...(kwargs as Record<string, unknown>), enable_thinking: false }
    }
    delete body.reasoning_effort
    return body
  }

  private canUi(job: Job): boolean {
    return job.uiCalls < MAX_UI_CALLS_PER_ALARM
  }

  private spendUi(job: Job): void {
    job.uiCalls++
  }

  /** Колбэки стрима: превью текста и счётчик размышлений. */
  private streamHandlers(job: Job, base: string, reasoningSoFar = job.reasoning.length) {
    let edits = 0
    let lastEdit = 0
    let reasoningEdits = 0
    let lastReasoningEdit = 0
    // Если Telegram один раз не принял сообщение, не долбим его на каждом
    // куске SSE: иначе один сбой превращается в сотни бесполезных запросов.
    let previewUnavailable = false
    let reasoningUnavailable = false

    return {
      onDelta: async (segText: string) => {
        if (this.cancelled.has(job.id)) throw new CancelledSignal()

        const full = base + segText
        job.textSoFar = full
        const now = Date.now()

        if (!job.previewId) {
          if (previewUnavailable || !this.canUi(job)) return
          this.spendUi(job)
          const id = await sendPlain(this.env, targetOf(job.chatId, job.threadId), this.previewText(full))
          if (id) {
            job.previewId = id
            lastEdit = now
          } else {
            previewUnavailable = true
          }
          return
        }
        if (edits >= MAX_PREVIEW_EDITS || now - lastEdit < PREVIEW_EVERY_MS || !this.canUi(job)) return

        this.spendUi(job)
        lastEdit = now
        edits++
        await editMessage(this.env, targetOf(job.chatId, job.threadId), job.previewId, this.previewText(full), { plain: true })
      },

      onReasoning: async (fullReasoning: string) => {
        if (job.think === 'off') return
        const now = Date.now()
        // считаем суммарно по всем раундам, иначе счётчик «скачет» назад
        const total = reasoningSoFar + fullReasoning.length
        const text = `🧠 Размышления нейросети… ${total} символов`

        if (!job.reasoningId) {
          if (reasoningUnavailable || !this.canUi(job)) return
          this.spendUi(job)
          const id = await sendPlain(this.env, targetOf(job.chatId, job.threadId), text)
          if (id) {
            job.reasoningId = id
            lastReasoningEdit = now
          } else {
            reasoningUnavailable = true
          }
          return
        }
        if (reasoningEdits >= MAX_REASONING_EDITS || now - lastReasoningEdit < REASONING_EVERY_MS || !this.canUi(job)) {
          return
        }

        this.spendUi(job)
        lastReasoningEdit = now
        reasoningEdits++
        await editMessage(this.env, targetOf(job.chatId, job.threadId), job.reasoningId, text, { plain: true })
      },
    }
  }

  private appendReasoning(job: Job, delta: string): void {
    if (!delta) return
    job.reasoning += delta
  }

  private toolStatus(calls: ToolCall[]): string {
    const names = calls.map((c) => c.function.name)
    if (names.some((n) => n === 'open_url')) return '📄 Открываю страницу…'
    return '🔎 Ищу в интернете…'
  }

  private previewText(full: string): string {
    if (full.length <= SINGLE_LIMIT) return full || '▍'
    const head = full.slice(0, SINGLE_LIMIT - 260)
    return `${head}\n\n⏳ … ${full.length.toLocaleString('ru-RU')} символов`
  }

  /**
   * Собирает сообщения для API. Картинки подтягиваются из KV и разворачиваются
   * в мультимодальный content. Всего не больше MAX_IMAGES, чтобы запрос не
   * раздулся: у vision-моделей каждый снимок стоит токенов.
   */
  private async buildMessages(job: Job, system: string | null): Promise<ApiMessage[]> {
    const messages: ApiMessage[] = []

    // Текущее время в начало не кладём: системный промпт должен оставаться
    // стабильным, иначе провайдер не кеширует его префикс. Расшифровка меток
    // статическая, а фактическое «сейчас» — в последнем сообщении.
    const base = [system, system || job.web ? WEB_SYSTEM_HINT : '', timeHint(this.env)]
      .filter(Boolean)
      .join('\n\n')
    messages.push({ role: 'system', content: base })

    const withImages = job.history.filter((m) => m.role === 'user' && (m.images?.length ?? 0) > 0)
    const keep = new Set(withImages.slice(-MAX_IMAGE_MESSAGES).map((m) => m.ts))

    // Паузу показываем только между вопросами пользователя: именно она
    // означает «сколько человек отсутствовал».
    let prevUserAt: number | null = null

    for (const m of job.history) {
      const at = m.sentAt ?? m.ts
      const gap = m.role === 'user' && prevUserAt !== null ? at - prevUserAt : null
      if (m.role === 'user') prevUserAt = at
      const stamped = `${historyPrefix(at, this.env, gap)} ${m.content}`

      if (m.role === 'user' && (m.images?.length ?? 0) > 0) {
        if (!keep.has(m.ts)) {
          messages.push({ role: 'user', content: `${stamped}\n\n[изображение больше не передаётся]` })
          continue
        }
        const parts = await this.loadImageParts(job.chatId, m.images!, stamped)
        messages.push({ role: 'user', content: parts })
        continue
      }
      messages.push({ role: m.role, content: stamped })
    }

    const sentAt = job.sentAt ?? Date.now()
    const gap = prevUserAt !== null ? sentAt - prevUserAt : null
    const prefix = currentPrefix(sentAt, Date.now(), this.env, gap)

    if (job.images?.length) {
      const parts = await this.loadImageParts(job.chatId, job.images, `${prefix} ${job.text}`)
      messages.push({ role: 'user', content: parts })
    } else {
      messages.push({ role: 'user', content: `${prefix} ${job.text}` })
    }

    if (job.textSoFar.length > 0) {
      const tail = job.textSoFar.slice(-6_000)
      messages.push({ role: 'assistant', content: tail })
      messages.push({ role: 'user', content: CONTINUE_PROMPT })
    }

    return messages
  }

  private async loadImageParts(chatId: number, ids: string[], text: string): Promise<ContentPart[]> {
    const parts: ContentPart[] = []
    if (text.trim()) parts.push({ type: 'text', text })

    for (const id of ids) {
      const dataUrl = await loadImage(this.env, chatId, id)
      if (dataUrl) parts.push({ type: 'image_url', image_url: { url: normalizeImageDataUrl(dataUrl) } })
    }

    // если картинки не нашлись (истёк TTL) — остаётся хотя бы текст
    if (parts.length === 0) parts.push({ type: 'text', text: text || '[изображение]' })
    return parts
  }

  private addUsage(job: Job, res: ChatResult): void {
    if (!res.usage) return
    job.promptTokens += res.usage.prompt_tokens ?? 0
    job.outTokens += res.usage.completion_tokens ?? 0
    job.cachedTokens += res.usage.prompt_tokens_details?.cached_tokens ?? 0
  }

  private async throttle(job: Job): Promise<void> {
    const interval = limiterInterval(job.provider)
    if (interval <= 0) return
    const id = this.env.LIMITER.idFromName(job.provider)
    await this.env.LIMITER.get(id).fetch('https://limiter/wait', {
      method: 'POST',
      body: JSON.stringify({ interval, maxWait: 30_000 }),
    })
  }

  /* ------------------------------ финал ------------------------------ */

  private async complete(job: Job): Promise<void> {
    const answer = job.textSoFar.trim()

    if (!answer) {
      job.status = 'failed'
      job.error =
        job.finishReason === 'length'
          ? '⚠️ Модель истратила лимит на размышления и не успела ответить. Уменьшите уровень: /think low'
          : 'Модель вернула пустой ответ. Попробуйте ещё раз или смените модель: /model'
      job.failureAttempts = 0
      await this.upsertJob(job)
      await this.state.storage.setAlarm(Date.now() + 1_000)
      return
    }

    job.status = 'delivering'
    job.deliveryAttempts = 0
    job.deliveryDone = false
    await this.upsertJob(job)
    await this.attemptDelivery(job)
  }

  /**
   * Доставка уже готового ответа. Запускается отдельным alarm: если прошлый
   * invocation исчерпал 50 внешних подзапросов, у этого снова полный лимит.
   */
  private async attemptDelivery(job: Job): Promise<void> {
    const answer = job.textSoFar.trim()
    if (!answer) {
      job.status = 'failed'
      job.error = 'Модель вернула пустой ответ. Попробуйте ещё раз или смените модель: /model'
      job.failureAttempts = 0
      await this.upsertJob(job)
      await this.state.storage.setAlarm(Date.now() + 1_000)
      return
    }

    job.deliveryAttempts = (job.deliveryAttempts ?? 0) + 1
    let delivered = false
    try {
      delivered = await this.deliverAnswer(job, answer)
    } catch (e) {
      console.error('deliverAnswer failed', e)
    }

    if (!delivered) {
      if (job.deliveryAttempts < MAX_DELIVERY_ATTEMPTS) {
        await this.upsertJob(job)
        await this.state.storage.setAlarm(Date.now() + 2_000)
        return
      }

      // Совсем не вышло: ответ сохраняем в контекст, чтобы его можно было
      // попросить повторить, и сообщаем об этом в следующем alarm.
      try {
        await this.saveTurn(job, answer)
      } catch (e) {
        console.error('saveTurn failed after delivery failure', e)
      }
      job.status = 'failed'
      job.error = [
        '⚠️ Ответ сгенерирован, но Telegram не принял его после нескольких попыток.',
        'Он сохранён в контексте диалога — напишите «повтори ответ», и я отправлю его снова.',
      ].join('\n')
      job.failureAttempts = 0
      await this.upsertJob(job)
      await this.state.storage.setAlarm(Date.now() + 2_000)
      return
    }

    // Фиксируем доставку ДО побочных сообщений: ретрай не должен
    // продублировать ответ, даже если упадёт отправка файла размышлений.
    job.deliveryDone = true
    await this.upsertJob(job)
    try {
      await this.saveTurn(job, answer)
    } catch (e) {
      // Ответ уже доставлен; сбой записи контекста не должен превращаться
      // в «ошибку доставки» и повторную отправку.
      console.error('saveTurn failed', e)
    }
    await this.deliverReasoning(job)
    await this.sendDoneNotice(job)
    await this.dropJob(job)
  }

  /** Сохраняет пару «вопрос — ответ» в диалог и обновляет расход токенов. */
  private async saveTurn(job: Job, answer: string): Promise<void> {
    const dialog = await loadDialog(this.env, job.chatId, job.dialogId)
    if (!dialog) {
      console.error('saveTurn: dialog not found', job.chatId, job.dialogId)
      return
    }

    const now = Date.now()
    const first = dialog.messages.length === 0
    dialog.messages.push({
      role: 'user',
      content: job.text,
      ts: now,
      // Время ответа Telegram, а не сохранения: иначе паузы между вопросами
      // считались бы с задержкой на генерацию.
      sentAt: job.sentAt ?? now,
      ...(job.images?.length ? { images: job.images } : {}),
    })
    dialog.messages.push({ role: 'assistant', content: answer, ts: now })
    dialog.messages = this.trimByTokens(dialog.messages, job.maxCtx)
    const recent = dialog.recentUpdateIds ?? []
    dialog.recentUpdateIds = [...recent.filter((id) => id !== job.updateId), job.updateId].slice(-20)
    dialog.usage.prompt += job.promptTokens
    dialog.usage.completion += job.outTokens
    dialog.usage.requests += 1
    dialog.lastUsage = {
      prompt: job.promptTokens,
      completion: job.outTokens,
      at: now,
      cached: job.cachedTokens,
    }
    if (first && (dialog.title === 'Мой диалог' || dialog.title === 'Новый диалог')) {
      dialog.title = titleFrom(job.text)
    }
    await saveDialog(this.env, job.chatId, dialog)
  }

  /**
   * «Модель закончила отвечать» с автоудалением.
   * Один send + один delete вместо четырёх правок: на бесплатном плане
   * каждый вызов Telegram — это внешний подзапрос.
   */
  private async sendDoneNotice(job: Job): Promise<void> {
    const target = targetOf(job.chatId, job.threadId)
    const id = await sendPlain(this.env, target, '✅ Модель закончила отвечать')
    if (!id) return
    await sleep(4_000)
    await deleteMessage(this.env, target, id)
  }

  private async finishCancelled(job: Job): Promise<void> {
    job.status = 'cancelled'
    if (job.previewId) {
      await editMessage(
        this.env,
        targetOf(job.chatId, job.threadId),
        job.previewId,
        `${job.textSoFar.slice(0, SINGLE_LIMIT - 200) || '_'}
\n\n⏹ Остановлено`,
        { plain: true },
      )
    } else {
      await sendMessage(this.env, targetOf(job.chatId, job.threadId), '⏹ Генерация остановлена.')
    }
    await this.deliverReasoning(job)
    await this.dropJob(job)
  }

  /** Возвращает true, если ответ реально ушёл в Telegram. */
  private async deliverAnswer(job: Job, answer: string): Promise<boolean> {
    const plan = planDelivery(answer)

    if (plan.mode === 'single') {
      return this.deliverText(job, answer)
    }

    if (plan.mode === 'batch') {
      const parts = plan.parts
      // Первую часть правит превью; если правка не удалась — отправляем
      // её НОВЫМ сообщением. Раньше при сбое правки терялась именно она.
      const firstOk = await this.deliverText(job, parts[0]!)
      let restOk = true
      for (const part of parts.slice(1)) {
        const id = await sendMessage(this.env, targetOf(job.chatId, job.threadId), part, { strict: true })
        if (!id) restOk = false
      }
      return firstOk && restOk
    }

    // file: большой ответ приходит документом, в чате остаётся сводка
    const note = [
      `📄 **Ответ большой**: ${answer.length.toLocaleString('ru-RU')} символов, ${humanSize(answer)}.`,
      `Токенов: ${job.outTokens.toLocaleString('ru-RU')}.`,
      'Полный текст — в файле ниже.',
      '',
      '---',
      '',
      answer.slice(0, 900),
    ].join('\n')

    const noteOk = await this.deliverText(job, note)
    const docId = await sendDocument(
      this.env,
      targetOf(job.chatId, job.threadId),
      `answer-${timestamp()}.md`,
      fileSafe(answer),
      { caption: `Полный ответ · ${job.model}` },
    )
    return noteOk && docId !== null
  }

  /** Правка превью, а при её сбое — отправка нового сообщения. */
  private async deliverText(job: Job, text: string): Promise<boolean> {
    if (job.previewId) {
      if (await editMessage(this.env, targetOf(job.chatId, job.threadId), job.previewId, text, { html: true })) return true
      if (await editMessage(this.env, targetOf(job.chatId, job.threadId), job.previewId, text, { plain: true })) return true
    }
    return (await sendMessage(this.env, targetOf(job.chatId, job.threadId), text, { strict: true })) !== null
  }

  private async deliverReasoning(job: Job): Promise<void> {
    const reasoning = job.reasoning.trim()
    if (!reasoning) return

    const summary = `🧠 Размышления: ${reasoning.length.toLocaleString('ru-RU')} символов, ${humanSize(reasoning)}`
    if (job.reasoningId) {
      await editMessage(this.env, targetOf(job.chatId, job.threadId), job.reasoningId, summary, { plain: true })
    } else {
      await sendMessage(this.env, targetOf(job.chatId, job.threadId), summary)
    }

    const header = [
      `# Размышления · ${job.model}`,
      '',
      `- диалог: ${job.dialogId}`,
      `- сегментов: ${job.segments}`,
      `- токенов ответа: ${job.outTokens}`,
      '',
      '---',
      '',
    ].join('\n')

    await sendDocument(this.env, targetOf(job.chatId, job.threadId), `reasoning-${timestamp()}.md`, fileSafe(header + reasoning), {
      caption: 'Размышления нейросети',
    })
  }

  private trimByTokens(messages: ChatMsg[], maxCtx: number): ChatMsg[] {
    const limit = charsForTokens(maxCtx)
    let chars = 0
    const out: ChatMsg[] = []
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (out.length > 0 && chars + m.content.length > limit) break
      chars += m.content.length
      out.unshift(m)
    }
    return out
  }
}
