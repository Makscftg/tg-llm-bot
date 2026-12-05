import type { Env, TgUpdate } from './types'
import { runnerKey } from './target'
import { handleUpdate } from './bot'
import { ADMIN_ONLY_COMMANDS, BOT_COMMANDS } from './commands'
import { adminId } from './access'
import { getProviders } from './providers'
import {
  getDialogForTarget,
  loadImage,
  loadUser,
  modelSupportsVision,
  resolveApiKey,
  visionModels,
} from './db'
import { completeChat, humanizeLlmError } from './llm'
import { TEST_IMAGE } from './testimage'
import { normalizeImageDataUrl } from './tg'
import { fetchPage, isHtml } from './webtools'
import { base64ToBytes } from './audio'
import { classifyFile, extractFile } from './files'
import { extractReadable } from './extract'

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })

async function telegram(env: Env, method: string, payload: Record<string, unknown>): Promise<unknown> {
  const base = (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '')
  const res = await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return res.json()
}

export { ChatRunner } from './runner'
export { Limiter } from './limiter'

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
      return json({ ok: true, service: 'tg-llm-bot' })
    }

    /**
     * Одноразовая настройка после деплоя:
     *   https://<worker>/setup?secret=<WEBHOOK_SECRET>
     * Ставит вебхук и меню команд. Повторный вызов безопасен.
     */
    if (request.method === 'GET' && url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const webhookUrl = `${url.origin}/webhook`
      const setWebhook = await telegram(env, 'setWebhook', {
        url: webhookUrl,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: false,
      })

      const userCommands = BOT_COMMANDS.filter((c) => !ADMIN_ONLY_COMMANDS.has(c.command))
      const setCommands = await telegram(env, 'setMyCommands', { commands: userCommands })

      // админу — отдельное меню в его личном чате
      const admin = adminId(env)
      let setAdminCommands: unknown = null
      if (admin !== null) {
        setAdminCommands = await telegram(env, 'setMyCommands', {
          commands: BOT_COMMANDS,
          scope: { type: 'chat', chat_id: admin },
        })
      }

      const info = await telegram(env, 'getWebhookInfo', {})
      return json({ ok: true, webhookUrl, setWebhook, setCommands, setAdminCommands, info })
    }

    /**
     * Проверка форум-группы:
     *   /debug/group?chat=<id>&secret=<WEBHOOK_SECRET>
     * Показывает, включены ли темы, видит ли бот все сообщения и хватает ли прав.
     */
    if (request.method === 'GET' && url.pathname === '/debug/group') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const chatId = Number(url.searchParams.get('chat'))
      if (!Number.isFinite(chatId) || chatId === 0) {
        return json({ ok: false, error: 'chat required (id группы, например -100...)' }, 400)
      }

      try {
        const me = (await telegram(env, 'getMe', {})) as {
          ok?: boolean
          result?: { id: number; username?: string; can_read_all_group_messages?: boolean }
        }
        const chat = (await telegram(env, 'getChat', { chat_id: chatId })) as {
          ok?: boolean
          result?: {
            id: number
            type?: string
            title?: string
            is_forum?: boolean
            permissions?: Record<string, boolean>
          }
        }
        const member =
          me.result?.id != null
            ? ((await telegram(env, 'getChatMember', {
                chat_id: chatId,
                user_id: me.result.id,
              })) as { ok?: boolean; result?: { status?: string; can_manage_topics?: boolean } })
            : null

        const bot = me.result
        const group = chat.result
        const rights = member?.result

        return json({
          ok: true,
          bot: {
            id: bot?.id ?? null,
            username: bot?.username ?? null,
            can_read_all_group_messages: bot?.can_read_all_group_messages ?? null,
            privacy_ok: bot?.can_read_all_group_messages === true,
          },
          chat: {
            id: group?.id ?? chatId,
            type: group?.type ?? null,
            title: group?.title ?? null,
            is_forum: group?.is_forum ?? null,
            topics_ok: group?.is_forum === true,
          },
          member: {
            status: rights?.status ?? null,
            can_manage_topics: rights?.can_manage_topics ?? null,
            admin_ok: rights?.status === 'administrator' || rights?.status === 'creator',
          },
          hints: [
            bot?.can_read_all_group_messages === true
              ? null
              : 'В @BotFather: /setprivacy → Disable, затем вызовите /setup?secret=...',
            group?.is_forum === true ? null : 'Включите темы: настройки группы → Topics',
            rights?.can_manage_topics === true
              ? null
              : 'Выдайте боту админку с правом «Manage topics»',
          ].filter(Boolean),
        })
      } catch (e) {
        return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502)
      }
    }

    /**
     * Диагностика очереди: /debug/runner?chat=<id>&secret=<WEBHOOK_SECRET>
     * Для темы добавьте &thread=<message_thread_id>.
     */
    if (request.method === 'GET' && url.pathname === '/debug/runner') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const chat = url.searchParams.get('chat')
      if (!chat) return json({ ok: false, error: 'chat required' }, 400)
      const thread = Number(url.searchParams.get('thread') || 0)
      const stub = env.RUNNER.get(env.RUNNER.idFromName(runnerKey(Number(chat), thread)))
      const res = await stub.fetch('https://runner/status')
      return new Response(await res.text(), { headers: { 'content-type': 'application/json' } })
    }

    /**
     * Диагностика провайдера из самого воркера (его egress-IP):
     *   /debug/provider?secret=...&provider=packet
     */
    if (request.method === 'GET' && url.pathname === '/debug/provider') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const provider = url.searchParams.get('provider') || env.DEFAULT_PROVIDER || 'packet'
      const providers = getProviders(env)
      const def = providers[provider]
      if (!def) return json({ ok: false, error: 'unknown provider' }, 400)

      const key = await resolveApiKey(env, provider)
      if (!key) return json({ ok: false, error: 'no key' }, 400)

      const t0 = Date.now()
      try {
        const res = await fetch(`${def.baseUrl}/models`, {
          headers: { authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(15_000),
        })
        const raw = await res.text()
        return json({
          ok: res.ok,
          provider,
          baseUrl: def.baseUrl,
          status: res.status,
          ms: Date.now() - t0,
          cfRay: res.headers.get('cf-ray'),
          mitigated: res.headers.get('cf-mitigated'),
          bodyPreview: raw.slice(0, 300),
        })
      } catch (e) {
        return json({ ok: false, provider, error: String(e), ms: Date.now() - t0 }, 502)
      }
    }

    /**
     * Проверка извлечения текста из файла:
     *   /debug/file?secret=...&name=test.pdf&b64=<base64>
     */
    if (request.method === 'GET' && url.pathname === '/debug/file') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const b64 = url.searchParams.get('b64')
      const name = url.searchParams.get('name') || 'file.txt'
      if (!b64) return json({ ok: false, error: 'b64 required' }, 400)

      const profile = classifyFile(name, '')
      try {
        const bytes = base64ToBytes(b64)
        const out = await extractFile(bytes, profile)
        return json({
          ok: true,
          kind: profile.kind,
          label: out.label,
          pages: out.pages ?? null,
          truncated: out.truncated,
          chars: out.text.length,
          text: out.text.slice(0, 800),
        })
      } catch (e) {
        return json({ ok: false, kind: profile.kind, error: String(e) }, 502)
      }
    }

    /**
     * Проверка голосового пайплайна:
     *   /debug/voice?secret=...&text=привет
     * Генерирует речь через Workers AI и сразу расшифровывает её Whisper.
     */
    if (request.method === 'GET' && url.pathname === '/debug/voice') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      // если передан wav=<base64>, проверяем Whisper напрямую (без TTS)
      const wav = url.searchParams.get('wav')
      if (wav) {
        try {
          const bytes = base64ToBytes(wav)
          const asr = (await env.AI.run('@cf/openai/whisper', { audio: [...bytes] })) as any
          return json({ ok: true, path: 'direct', audioBytes: bytes.length, heard: asr?.text ?? null, raw: asr })
        } catch (e) {
          return json({ ok: false, path: 'direct', error: String(e) }, 502)
        }
      }

      const phrase = url.searchParams.get('text') || 'Привет, это проверка расшифровки.'

      if (url.searchParams.get('tts') === 'aura') {
        try {
          const stream = (await env.AI.run('@cf/deepgram/aura-1', {
            text: phrase,
            speaker: 'angus',
            encoding: 'opus',
            container: 'ogg',
          })) as unknown as ReadableStream

          const chunks: Uint8Array[] = []
          const reader = stream.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (value) chunks.push(value as Uint8Array)
          }
          const total = chunks.reduce((n, c) => n + c.byteLength, 0)
          const ogg = new Uint8Array(total)
          let off = 0
          for (const c of chunks) { ogg.set(c, off); off += c.byteLength }

          const magic = String.fromCharCode(...ogg.slice(0, 4))
          const asr = (await env.AI.run('@cf/openai/whisper', { audio: Array.from(ogg) })) as any

          return json({
            ok: true,
            source: 'aura-1 ogg/opus',
            phrase,
            audioBytes: ogg.length,
            magic,
            heard: asr?.text ?? null,
          })
        } catch (e) {
          return json({ ok: false, source: 'aura-1', error: String(e) }, 502)
        }
      }
      const t0 = Date.now()

      try {
        const tts = (await env.AI.run('@cf/myshell-ai/melotts', {
          prompt: phrase,
          lang: 'ru',
        })) as { audio?: string }

        if (!tts?.audio) return json({ ok: false, step: 'tts', error: 'нет аудио в ответе' }, 502)

        const audioBytes = base64ToBytes(tts.audio)
        const asr = (await env.AI.run('@cf/openai/whisper', {
          audio: [...audioBytes],
        })) as { text?: string; transcription?: string; word_count?: number }

        return json({
          ok: true,
          ms: Date.now() - t0,
          phrase,
          audioBytes: audioBytes.length,
          heard: asr?.text ?? asr?.transcription ?? null,
          wordCount: asr?.word_count ?? null,
        })
      } catch (e) {
        return json({ ok: false, error: String(e), ms: Date.now() - t0 }, 502)
      }
    }

    /**
     * Проверка доступа к внешнему сайту из воркера:
     *   /debug/fetch?secret=...&url=https://example.com
     */
    if (request.method === 'GET' && url.pathname === '/debug/fetch') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const target = url.searchParams.get('url')
      if (!target) return json({ ok: false, error: 'url required' }, 400)

      const raw = url.searchParams.get('raw') === '1'

      try {
        const page = await fetchPage(target, { timeoutMs: 15_000 })
        return json({
          ok: true,
          finalUrl: page.url,
          status: page.status,
          contentType: page.contentType,
          bytes: page.bytes,
          redirected: page.redirected,
          looksHtml: isHtml(page.contentType, page.body),
          mentionsCloudflare: /cloudflare|durable|workers/i.test(page.body),
          hasChallenge: /attention required|just a moment|cf-challenge|captcha/i.test(page.body),
          preview: page.body.slice(0, raw ? 200_000 : 200),
        })
      } catch (e) {
        return json({ ok: false, error: e instanceof Error ? e.message : String(e), status: (e as any)?.status ?? 0 }, 502)
      }
    }

    /**
     * Извлечение статьи из страницы:
     *   /debug/extract?secret=...&url=https://...
     */
    if (request.method === 'GET' && url.pathname === '/debug/extract') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const target = url.searchParams.get('url')
      if (!target) return json({ ok: false, error: 'url required' }, 400)

      try {
        const page = await fetchPage(target, { timeoutMs: 20_000 })
        const art = extractReadable(page.body, page.url)
        return json({
          ok: true,
          url: page.url,
          status: page.status,
          bytes: page.bytes,
          title: art.title,
          site: art.siteName,
          fallback: art.fallback,
          textLen: art.text.length,
          text: art.text.slice(0, 1200),
        })
      } catch (e) {
        return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502)
      }
    }

    /**
     * Состояние пользователя и способности выбранной модели:
     *   /debug/state?secret=...&chat=<chatId>
     */
    if (request.method === 'GET' && url.pathname === '/debug/state') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const chat = Number(url.searchParams.get('chat'))
      if (!Number.isFinite(chat)) return json({ ok: false, error: 'chat required' }, 400)
      const thread = Number(url.searchParams.get('thread') || 0)

      const user = await loadUser(env, chat)
      const def = getProviders(env)[user.provider]
      const model = user.models[user.provider] || def?.defaultModel || ''
      const { dialog } = await getDialogForTarget(env, chat, thread)

      return json({
        ok: true,
        provider: user.provider,
        model,
        thread,
        vision: await modelSupportsVision(env, user.provider, model),
        visionModels: await visionModels(env, user.provider),
        thinking: user.thinking ?? 'off',
        web: user.web !== false,
        limits: { maxOut: user.maxOut, maxCtx: user.maxCtx, big: user.big ?? false },
        budgets: user.thinkBudgets ?? null,
        dialog: { id: dialog.id, title: dialog.title, messages: dialog.messages.length },
      })
    }

    /**
     * Проверка зрения из самого воркера: отправляет встроенную тестовую
     * картинку (красный квадрат, синий круг, «TEST 42») и возвращает ответ.
     *   /debug/vision?secret=...&provider=nvidia&model=...
     */
    if (request.method === 'GET' && url.pathname === '/debug/vision') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const provider = url.searchParams.get('provider') || 'nvidia'
      const providers = getProviders(env)
      const def = providers[provider]
      if (!def) return json({ ok: false, error: 'unknown provider' }, 400)

      const model = url.searchParams.get('model') || def.defaultModel
      const key = await resolveApiKey(env, provider)
      if (!key) return json({ ok: false, error: 'no key' }, 400)

      // если передан key=<id>, берём картинку из KV пользователя (для проверки реальных фото)
      const imgId = url.searchParams.get('key')
      const chatForImg = Number(url.searchParams.get('chat') ?? '0')
      let imageUrl = TEST_IMAGE
      if (imgId && Number.isFinite(chatForImg) && chatForImg > 0) {
        const stored = await loadImage(env, chatForImg, imgId)
        if (!stored) return json({ ok: false, error: 'image not found in KV' }, 404)
        imageUrl = normalizeImageDataUrl(stored)
      }

      const t0 = Date.now()
      try {
        const res = await completeChat({
          baseUrl: def.baseUrl,
          apiKey: key,
          model,
          maxTokens: 400,
          extraBody: { chat_template_kwargs: { enable_thinking: false } },
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Опиши: фигуры, цвета и текст на картинке. Кратко.' },
                { type: 'image_url', image_url: { url: imageUrl } },
              ],
            },
          ],
          signal: AbortSignal.timeout(90_000),
        })
        return json({
          ok: true,
          provider,
          model,
          ms: Date.now() - t0,
          imageKB: Math.round((imageUrl.length * 3) / 4 / 1024),
          imageMime: imageUrl.slice(5, imageUrl.indexOf(';')),
          finish: res.finishReason,
          usage: res.usage,
          answer: res.text,
        })
      } catch (e) {
        return json({ ok: false, model, error: humanizeLlmError(e), ms: Date.now() - t0 }, 502)
      }
    }

    if (request.method !== 'POST' || url.pathname !== '/webhook') {
      return json({ ok: false, error: 'not found' }, 404)
    }

    if (!env.WEBHOOK_SECRET || request.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET) {
      return json({ ok: false, error: 'forbidden' }, 403)
    }

    let update: TgUpdate
    try {
      update = (await request.json()) as TgUpdate
    } catch {
      return json({ ok: false, error: 'bad request' }, 400)
    }

    // Обработка синхронная: Telegram ждёт ответ до ~60 с, а модель укладывается
    // в LLM_TIMEOUT_MS. Ответ 200 отдаём в любом случае, иначе будут ретраи.
    try {
      await handleUpdate(update, env)
    } catch (e) {
      console.error('handleUpdate failed', e)
    }

    return new Response('ok')
  },
} satisfies ExportedHandler<Env>
