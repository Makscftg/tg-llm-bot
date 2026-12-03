import type { ApiMessage, ChatResult, ToolCall, ToolSpec } from './types'

export class LlmError extends Error {
  constructor(
    message: string,
    public status = 0,
    public detail = '',
  ) {
    super(message)
  }
}

export interface ChatOptions {
  baseUrl: string
  apiKey: string
  model: string
  messages: ApiMessage[]
  tools?: ToolSpec[]
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  /** Доп. поля тела запроса: параметры размышлений, кэша и т.п. */
  extraBody?: Record<string, unknown>
}

function buildBody(opts: ChatOptions, stream: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream,
  }
  if (stream) body.stream_options = { include_usage: true }
  if (opts.maxTokens) body.max_tokens = opts.maxTokens
  if (typeof opts.temperature === 'number') body.temperature = opts.temperature
  if (opts.tools && opts.tools.length > 0) body.tools = opts.tools
  if (opts.extraBody) Object.assign(body, opts.extraBody)
  return body
}

function asText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('')
  }
  return ''
}

/** Один вызов без стриминга. Используется для моделей с tools и как фолбэк. */
export async function completeChat(opts: ChatOptions): Promise<ChatResult> {
  const res = await fetch(`${opts.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${opts.apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(buildBody(opts, false)),
    signal: opts.signal,
  })

  const raw = await res.text()

  if (!res.ok) {
    throw new LlmError(extractError(raw) || `HTTP ${res.status}`, res.status, raw.slice(0, 500))
  }

  let json: any
  try {
    json = JSON.parse(raw)
  } catch {
    throw new LlmError('Провайдер вернул не JSON', res.status, raw.slice(0, 300))
  }

  const choice = json?.choices?.[0] ?? {}
  const message = choice?.message ?? {}

  return {
    text: asText(message.content).trim(),
    toolCalls: Array.isArray(message.tool_calls) ? message.tool_calls : [],
    usage: json?.usage,
    finishReason: choice?.finish_reason,
    reasoning: typeof message.reasoning_content === 'string' ? message.reasoning_content : '',
  }
}

/**
 * Стриминг SSE: каждый кусок content отдаём в onDelta.
 * reasoning_content игнорируем — пользователю нужен только ответ.
 */
export async function streamChat(
  opts: ChatOptions & {
    onDelta?: (fullText: string) => void | Promise<void>
    onReasoning?: (fullReasoning: string, delta: string) => void | Promise<void>
  },
): Promise<ChatResult> {
  const res = await fetch(`${opts.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${opts.apiKey}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify(buildBody(opts, true)),
    signal: opts.signal,
  })

  if (!res.ok) {
    const raw = await res.text()
    throw new LlmError(extractError(raw) || `HTTP ${res.status}`, res.status, raw.slice(0, 500))
  }
  if (!res.body) throw new LlmError('Провайдер не вернул поток', res.status)

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let reasoning = ''
  let usage: ChatResult['usage']
  let finishReason: string | undefined
  /** tool_calls приходят кусками: id и имя в первом, аргументы по частям */
  const toolAcc = new Map<number, { id?: string; name?: string; args: string }>()

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (!payload || payload === '[DONE]') continue

      let chunk: any
      try {
        chunk = JSON.parse(payload)
      } catch {
        continue
      }

      const choice = chunk?.choices?.[0]
      if (choice?.finish_reason) finishReason = choice.finish_reason

      const reasoningDelta = choice?.delta?.reasoning_content
      if (typeof reasoningDelta === 'string' && reasoningDelta.length > 0) {
        reasoning += reasoningDelta
        if (opts.onReasoning) await opts.onReasoning(reasoning, reasoningDelta)
      }

      const delta = choice?.delta?.content
      if (typeof delta === 'string' && delta.length > 0) {
        text += delta
        if (opts.onDelta) await opts.onDelta(text)
      }

      const toolDeltas = choice?.delta?.tool_calls
      if (Array.isArray(toolDeltas)) {
        for (const td of toolDeltas) {
          const idx = typeof td?.index === 'number' ? td.index : toolAcc.size
          const entry = toolAcc.get(idx) ?? { args: '' }
          if (typeof td?.id === 'string') entry.id = td.id
          if (typeof td?.function?.name === 'string') entry.name = td.function.name
          if (typeof td?.function?.arguments === 'string') entry.args += td.function.arguments
          toolAcc.set(idx, entry)
        }
      }

      if (chunk?.usage) usage = chunk.usage
    }
  }

  const toolCalls: ToolCall[] = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.name)
    .map(([idx, v]) => ({
      id: v.id ?? `call_${idx}`,
      type: 'function' as const,
      function: { name: v.name!, arguments: v.args || '{}' },
    }))

  return { text: text.trim(), toolCalls, usage, finishReason, reasoning }
}

export interface ModelsResult {
  ids: string[]
  /** model id → поддерживает ли function calling */
  tools: Record<string, boolean>
  /** model id → принимает ли изображения */
  vision: Record<string, boolean>
}

export async function fetchModels(baseUrl: string, apiKey: string, signal?: AbortSignal): Promise<ModelsResult> {
  const res = await fetch(`${baseUrl}/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
    signal,
  })
  const raw = await res.text()
  if (!res.ok) throw new LlmError(extractError(raw) || `HTTP ${res.status}`, res.status, raw.slice(0, 300))

  let json: any
  try {
    json = JSON.parse(raw)
  } catch {
    throw new LlmError('Провайдер вернул не JSON', res.status, raw.slice(0, 300))
  }

  const list: unknown[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : []
  const ids: string[] = []
  const tools: Record<string, boolean> = {}
  const vision: Record<string, boolean> = {}

  for (const m of list) {
    if (typeof m === 'string') {
      ids.push(m)
      continue
    }
    const id = (m as any)?.id
    if (typeof id !== 'string' || id.length === 0) continue
    ids.push(id)

    // packet.ai: возможности в hai.supports_tools и hai.modalities
    const meta = (m as any)?.hai ?? m
    const flag = meta?.supports_tools ?? (m as any)?.supports_tools
    if (typeof flag === 'boolean') tools[id] = flag

    const modalities = meta?.modalities
    if (Array.isArray(modalities)) {
      vision[id] = modalities.some((x: unknown) => typeof x === 'string' && /image|vision/i.test(x))
    } else if (typeof (m as any)?.supports_vision === 'boolean') {
      vision[id] = (m as any).supports_vision
    }
  }

  return { ids: ids.sort(), tools, vision }
}

function extractError(raw: string): string {
  try {
    const j = JSON.parse(raw)
    return (
      j?.error?.message ||
      j?.error?.code ||
      j?.message ||
      (typeof j?.detail === 'string' ? j.detail : '') ||
      ''
    )
  } catch {
    return raw.slice(0, 200)
  }
}

/** Человеческий текст для Telegram вместо технического стектрейса. */
export function humanizeLlmError(e: unknown): string {
  if (e instanceof LlmError) {
    if (e.status === 401) return '🔑 Ключ не принят (401). Проверьте ключ: /key <провайдер> <ключ>.'
    if (e.status === 403) {
      const waf = /attention required|cloudflare|blocked/i.test(e.detail)
      return waf
        ? [
            '🚫 Провайдер заблокировал запрос на своей защите (403, Cloudflare WAF).',
            '',
            'Ключ тут ни при чём — блокируется IP, с которого идёт запрос.',
            'У Cloudflare Workers он общий и периодически попадает в бан.',
            '',
            'Что делать:',
            '• переключиться на другого провайдера: /provider',
            '• направить бота через свой релей (PACKET_BASE_URL)',
            '• проверить текущий статус: /ping',
          ].join('\n')
        : '🚫 403 от провайдера. Проверьте права ключа: /ping'
    }
    if (e.status === 404) return '🧭 Модель или эндпоинт не найдены (404). Выберите другую: /model'
    if (e.status === 422) {
      const detail = (e.message || '').slice(0, 200)
      return [
        `🚫 Провайдер отверг запрос (422)${detail ? `: ${detail}` : '.'}`,
        '',
        'Если это было фото — попробуйте ещё раз (формат теперь определяется по содержимому).',
        'Если повторяется: /vision и выберите другую модель, либо /model.',
      ].join('\n')
    }
    if (e.status === 429) return '⏳ Лимит запросов у провайдера (429). Подождите минуту.'
    if (e.status >= 500) return `🛠 Провайдер ответил ${e.status}. Это на их стороне, повторите позже.`
    return `⚠️ Ошибка провайдера ${e.status}: ${e.message.slice(0, 300)}`
  }
  if (e instanceof Error && e.name === 'AbortError') {
    return '⏱ Модель не ответила за отведённое время. Попробуйте другую модель или короче запрос.'
  }
  if (e instanceof Error && /too many subrequests/i.test(e.message)) {
    return [
      '⚠️ У воркера закончился лимит внешних запросов на один вызов (50 на бесплатном плане).',
      'Ответ не потерян — попробуйте ещё раз; следующий вызов начнётся с чистым лимитом.',
    ].join('\n')
  }
  if (e instanceof Error) return `⚠️ ${e.message.slice(0, 300)}`
  return '⚠️ Неизвестная ошибка.'
}
