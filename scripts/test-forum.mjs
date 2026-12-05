#!/usr/bin/env node
/**
 * Локальный смоук-тест форум-тем.
 *
 * Поднимает мок Telegram Bot API и wrangler dev, отправляет фейковые
 * апдейты и проверяет, что все создающие сообщения в группе уходят
 * с message_thread_id, а General остаётся без темы.
 *
 *   node scripts/test-forum.mjs
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const vars = Object.fromEntries(
  readFileSync(join(root, '.dev.vars'), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => {
      const i = line.indexOf('=')
      return [line.slice(0, i), line.slice(i + 1)]
    }),
)

if (!vars.TELEGRAM_BOT_TOKEN || !vars.WEBHOOK_SECRET || !vars.ADMIN_USER_ID) {
  console.error('В .dev.vars нужны TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET и ADMIN_USER_ID')
  process.exit(1)
}

const MOCK_PORT = 8788
const WORKER_PORT = 8787
const ADMIN = Number(vars.ADMIN_USER_ID)
const GROUP = -1000000000000 - Math.floor(Math.random() * 1_000_000)
const THREAD = 501
const PRIVATE = ADMIN - 1

let messageId = 1000
const calls = []
let nextThread = THREAD

function record(method, payload) {
  calls.push({ method, payload, at: Date.now() })
}

function json(res, body) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${MOCK_PORT}`)

  // Мок OpenAI-совместимого провайдера
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    record('llm', { stream: body.stream === true, model: body.model })

    if (body.stream === false) {
      return json(res, {
        choices: [{ message: { content: 'Тестовый ответ.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      })
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const thinking = body.chat_template_kwargs?.enable_thinking === true
    if (thinking) {
      for (const text of ['Думаю ', 'над ответом.']) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: text } }] })}\n\n`)
        await new Promise((r) => setTimeout(r, 20))
      }
    }
    const chunks = ['Тестовый ', 'ответ из ', 'мока.']
    for (const text of chunks) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
      await new Promise((r) => setTimeout(r, 30))
    }
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      })}\n\n`,
    )
    res.write('data: [DONE]\n\n')
    return res.end()
  }

  const m = /^\/bot[^/]+\/([^/]+)$/.exec(url.pathname)
  if (!m) {
    res.writeHead(404)
    return res.end('not found')
  }

  const method = m[1]
  let payload = {}
  const type = req.headers['content-type'] || ''
  if (type.includes('application/json')) {
    let raw = ''
    for await (const chunk of req) raw += chunk
    payload = raw ? JSON.parse(raw) : {}
  } else if (type.includes('multipart/form-data')) {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const field = (name) => {
      const found = new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(raw)
      return found?.[1]
    }
    payload.chat_id = field('chat_id')
    payload.message_thread_id = field('message_thread_id')
    payload.caption = field('caption')
  }
  record(method, payload)

  switch (method) {
    case 'getMe':
      return json(res, {
        ok: true,
        result: { id: 999000111, is_bot: true, username: 'test_bot', can_read_all_group_messages: true },
      })
    case 'getChat':
      return json(res, {
        ok: true,
        result: { id: GROUP, type: 'supergroup', title: 'Test Forum', is_forum: true },
      })
    case 'getChatMember':
      return json(res, { ok: true, result: { status: 'administrator', can_manage_topics: true } })
    case 'createForumTopic':
      return json(res, { ok: true, result: { message_thread_id: ++nextThread, name: payload.name } })
    case 'editForumTopic':
    case 'deleteForumTopic':
    case 'closeForumTopic':
      return json(res, { ok: true, result: true })
    case 'sendMessage':
    case 'sendDocument':
    case 'editMessageText':
    case 'sendChatAction':
    case 'deleteMessage':
    case 'answerCallbackQuery':
      return json(res, { ok: true, result: { message_id: ++messageId } })
    case 'setWebhook':
    case 'setMyCommands':
      return json(res, { ok: true, result: true })
    case 'getWebhookInfo':
      return json(res, { ok: true, result: { url: '' } })
    default:
      return json(res, { ok: true, result: true })
  }
})

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(label, predicate, timeout = 25_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const hit = calls.find(predicate)
    if (hit) return hit
    await sleep(100)
  }
  throw new Error(`Таймаут: ${label}`)
}

async function sendUpdate(update) {
  const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': vars.WEBHOOK_SECRET,
    },
    body: JSON.stringify(update),
  })
  if (!res.ok) throw new Error(`webhook ${res.status}: ${await res.text()}`)
}

let updateId = 1
let wrangler = null
function message(chatId, text, extra = {}) {
  return {
    update_id: updateId++,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      from: { id: ADMIN, is_bot: false, first_name: 'Admin' },
      chat: {
        id: chatId,
        type: chatId === PRIVATE ? 'private' : 'supergroup',
        ...(chatId === GROUP ? { is_forum: true, title: 'Test Forum' } : {}),
      },
      text,
      ...extra,
    },
  }
}

function creates(chatId, since = 0) {
  return calls.filter(
    (c) =>
      c.at >= since &&
      ['sendMessage', 'sendDocument', 'sendChatAction'].includes(c.method) &&
      Number(c.payload.chat_id) === chatId,
  )
}

function assert(cond, text) {
  if (!cond) throw new Error(text)
}

async function main() {
  await new Promise((resolve) => server.listen(MOCK_PORT, '127.0.0.1', resolve))
  console.log(`✓ мок Telegram API на :${MOCK_PORT}`)

  wrangler = spawn(
    'npx',
    [
      'wrangler',
      'dev',
      '--local',
      '--ip',
      '127.0.0.1',
      '--port',
      String(WORKER_PORT),
      '--var',
      `TELEGRAM_API_BASE:http://127.0.0.1:${MOCK_PORT}`,
      '--var',
      `NVIDIA_BASE_URL:http://127.0.0.1:${MOCK_PORT}/v1`,
      '--var',
      'DEFAULT_PROVIDER:nvidia',
    ],
    {
      cwd: root,
      env: { ...process.env, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  )
  let logs = ''
  wrangler.stdout.on('data', (d) => (logs += d))
  wrangler.stderr.on('data', (d) => (logs += d))

  let ready = false
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/health`)
      if (res.ok) {
        ready = true
        break
      }
    } catch {
      /* ещё стартует */
    }
    await sleep(500)
  }
  if (!ready) throw new Error(`wrangler dev не поднялся:\n${logs.slice(-3000)}`)
  console.log(`✓ worker на :${WORKER_PORT}`)

  // 1. /new в General создаёт тему и пишет уже в неё
  const t0 = Date.now()
  await sendUpdate(message(GROUP, '/new Тест'))
  const created = await waitFor('createForumTopic', (c) => c.method === 'createForumTopic')
  assert(created.payload.chat_id === GROUP, 'createForumTopic: неверный chat_id')
  assert(created.payload.name === 'Тест', 'createForumTopic: неверное имя')
  const threadId = nextThread
  await waitFor('приветствие в теме', (c) => c.method === 'sendMessage' && Number(c.payload.message_thread_id) === threadId)
  console.log('✓ /new в General создал тему и ответил в неё')

  // 2. Команда в теме отвечает в тему
  const t1 = Date.now()
  await sendUpdate(message(GROUP, '/status', { message_thread_id: threadId, is_topic_message: true }))
  const statusSend = await waitFor('status в теме', (c) => c.method === 'sendMessage' && c.at >= t1)
  assert(Number(statusSend.payload.message_thread_id) === threadId, '/status: нет message_thread_id')
  console.log('✓ /status в теме отвечает в тему')

  // 3. /stop в теме — тоже ответ в тему
  const tStop = Date.now()
  await sendUpdate(message(GROUP, '/stop', { message_thread_id: threadId, is_topic_message: true }))
  const stopSend = await waitFor('stop в теме', (c) => c.method === 'sendMessage' && c.at >= tStop)
  assert(Number(stopSend.payload.message_thread_id) === threadId, '/stop: нет message_thread_id')
  console.log('✓ /stop в теме отвечает в тему')

  // 4. /chats в General — без темы
  const t2 = Date.now()
  await sendUpdate(message(GROUP, '/chats'))
  const chatsSend = await waitFor('chats в General', (c) => c.method === 'sendMessage' && c.at >= t2)
  assert(chatsSend.payload.message_thread_id === undefined, '/chats в General ушёл с thread_id')
  assert(String(chatsSend.payload.text).includes('Темы'), '/chats: нет списка тем')
  console.log('✓ /chats в General остаётся в General')

  // 4. /new в теме не создаёт новую тему
  const t3 = Date.now()
  await sendUpdate(message(GROUP, '/new Вторая', { message_thread_id: threadId, is_topic_message: true }))
  await waitFor('подсказка /new в теме', (c) => c.method === 'sendMessage' && c.at >= t3)
  assert(!calls.some((c) => c.method === 'createForumTopic' && c.at >= t3), '/new в теме создал тему')
  const newHint = calls.find((c) => c.method === 'sendMessage' && c.at >= t3)
  assert(Number(newHint.payload.message_thread_id) === threadId, '/new в теме: нет thread_id')
  console.log('✓ /new в теме не создаёт тему и отвечает в тему')

  // 5. /rename переименовывает тему
  const t4 = Date.now()
  await sendUpdate(message(GROUP, '/rename Новое имя', { message_thread_id: threadId, is_topic_message: true }))
  const edited = await waitFor('editForumTopic', (c) => c.method === 'editForumTopic' && c.at >= t4)
  assert(Number(edited.payload.message_thread_id) === threadId, 'editForumTopic: нет thread_id')
  assert(edited.payload.name === 'Новое имя', 'editForumTopic: неверное имя')
  console.log('✓ /rename переименовывает тему')

  // 6. Обычный текст в General — подсказка без темы
  const t5 = Date.now()
  await sendUpdate(message(GROUP, 'просто текст'))
  const generalHint = await waitFor('подсказка General', (c) => c.method === 'sendMessage' && c.at >= t5)
  assert(generalHint.payload.message_thread_id === undefined, 'подсказка General ушла с thread_id')
  assert(String(generalHint.payload.text).includes('General'), 'нет подсказки про General')
  console.log('✓ текст в General не создаёт диалог')

  // 7. Размышления: файл reasoning-*.md тоже должен уйти в тему
  const tThink = Date.now()
  await sendUpdate(message(GROUP, '/think low', { message_thread_id: threadId, is_topic_message: true }))
  await waitFor('think low', (c) => c.method === 'sendMessage' && c.at >= tThink)

  // 8. Полный цикл раннера в теме: превью, финал, файл размышлений, «закончила»
  const t6 = Date.now()
  await sendUpdate(
    message(GROUP, 'Привет, проверка стриминга', {
      message_thread_id: threadId,
      is_topic_message: true,
    }),
  )
  await waitFor('ответ модели', (c) => c.method === 'sendMessage' && c.at >= t6 && String(c.payload.text).includes('Модель закончила'), 40_000)
  const runnerCreates = creates(GROUP, t6)
  assert(runnerCreates.length > 0, 'раннер ничего не отправил')
  for (const c of runnerCreates) {
    assert(
      Number(c.payload.message_thread_id) === threadId,
      `${c.method} раннера ушёл без thread_id: ${JSON.stringify(c.payload).slice(0, 200)}`,
    )
  }
  const docs = calls.filter((c) => c.method === 'sendDocument' && c.at >= t6)
  assert(docs.length > 0, 'файл размышлений не отправлен')
  for (const d of docs) assert(Number(d.payload.message_thread_id) === threadId, 'sendDocument без thread_id')
  console.log(`✓ раннер: ${runnerCreates.length} создающих вызовов, все с thread_id; файл размышлений в теме`)

  // 8. Личка не получает thread_id
  const t7 = Date.now()
  await sendUpdate(message(PRIVATE, '/start'))
  const privateSend = await waitFor('start в личке', (c) => c.method === 'sendMessage' && c.at >= t7)
  assert(privateSend.payload.message_thread_id === undefined, 'личка получила message_thread_id')
  console.log('✓ личка работает без thread_id')

  // 9. /whoami в General показывает thread_id = 0
  const t8 = Date.now()
  await sendUpdate(message(GROUP, '/whoami'))
  const who = await waitFor('whoami', (c) => c.method === 'sendMessage' && c.at >= t8)
  assert(who.payload.message_thread_id === undefined, '/whoami в General ушёл с thread_id')
  console.log('✓ /whoami в General без thread_id')

  console.log('\nВсе проверки прошли.')
}

main()
  .catch((e) => {
    console.error('\n✗', e.message)
    process.exitCode = 1
  })
  .finally(async () => {
    server.close()
    // wrangler — дочерний процесс; убиваем группу.
    if (wrangler) {
      try {
        process.kill(-wrangler.pid, 'SIGTERM')
      } catch {
        /* ignore */
      }
    }
  })
