import type { Env, TgUpdate } from './types'
import { handleUpdate } from './bot'
import { ADMIN_ONLY_COMMANDS, BOT_COMMANDS } from './commands'
import { adminId } from './access'
import { getProviders } from './providers'
import { getCurrentDialog, loadUser, modelSupportsVision, resolveApiKey, visionModels } from './store'
import { completeChat, humanizeLlmError } from './llm'
import { TEST_IMAGE } from './testimage'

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
     * Диагностика очереди: /debug/runner?chat=<id>&secret=<WEBHOOK_SECRET>
     * Показывает, что сейчас генерируется и сколько в очереди.
     */
    if (request.method === 'GET' && url.pathname === '/debug/runner') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const chat = url.searchParams.get('chat')
      if (!chat) return json({ ok: false, error: 'chat required' }, 400)
      const stub = env.RUNNER.get(env.RUNNER.idFromName(chat))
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
     * Состояние пользователя и способности выбранной модели:
     *   /debug/state?secret=...&chat=<chatId>
     */
    if (request.method === 'GET' && url.pathname === '/debug/state') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('secret') !== env.WEBHOOK_SECRET) {
        return json({ ok: false, error: 'forbidden' }, 403)
      }
      const chat = Number(url.searchParams.get('chat'))
      if (!Number.isFinite(chat)) return json({ ok: false, error: 'chat required' }, 400)

      const user = await loadUser(env, chat)
      const def = getProviders(env)[user.provider]
      const model = user.models[user.provider] || def?.defaultModel || ''
      const { dialog } = await getCurrentDialog(env, chat)

      return json({
        ok: true,
        provider: user.provider,
        model,
        vision: await modelSupportsVision(env, user.provider, model),
        visionModels: await visionModels(env, user.provider),
        thinking: user.thinking ?? 'off',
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
                { type: 'image_url', image_url: { url: TEST_IMAGE } },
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
          imageKB: Math.round((TEST_IMAGE.length * 3) / 4 / 1024),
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
