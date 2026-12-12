# Развёртывание

Пошаговая инструкция: от пустой машины до работающего бота.
Всё укладывается в бесплатный план Cloudflare, карта не нужна.

## Что понадобится

| Что | Где взять |
|---|---|
| Node.js 20+ | https://nodejs.org |
| Аккаунт Cloudflare | https://dash.cloudflare.com/sign-up |
| Токен бота | [@BotFather](https://t.me/BotFather) → `/newbot` |
| Ключ провайдера | packet.ai · NVIDIA NIM · любой OpenAI-совместимый |

## 1. Код и зависимости

```bash
git clone https://github.com/Makscftg/tg-llm-bot.git
cd tg-llm-bot
npm install
npx wrangler login          # вход в Cloudflare в браузере
```

## 2. Хранилище

Основное состояние — D1, кэши и картинки — KV.

```bash
# D1: пользователи, диалоги, сообщения, токены, доступ
npx wrangler d1 create tg-llm-bot
```

Wrangler выведет `database_id`. Вставьте его в `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "tg-llm-bot"
database_id = "вставьте_id_сюда"
migrations_dir = "migrations"
```

Примените схему:

```bash
npx wrangler d1 migrations apply tg-llm-bot --remote
```

KV нужен для кэша моделей, антиспама, кэшей поиска и картинок:

```bash
npx wrangler kv namespace create STATE
```

```toml
[[kv_namespaces]]
binding = "STATE"
id = "вставьте_id_сюда"
```

Durable Objects (очередь и лимитер) создаются автоматически при первом деплое —
отдельная команда не нужна.

Биндинг Workers AI (`[ai] binding = "AI"`) нужен для расшифровки голоса и
включён в `wrangler.toml`. Он работает на бесплатном плане; ключ не требуется.

R2 не используется: для его включения Cloudflare требует платёжный метод даже
на free tier. Картинки лежат в KV (`img:<chat>:<id>`, TTL 7 дней).

## 3. Секреты

Всё, что нельзя хранить в репозитории, идёт секретами:

```bash
# токен бота от BotFather
npx wrangler secret put TELEGRAM_BOT_TOKEN

# случайная строка, это же значение проверяется в заголовке вебхука
openssl rand -hex 24 | npx wrangler secret put WEBHOOK_SECRET

# мастер-ключ шифрования API-ключей (32 байта в base64)
openssl rand -base64 32 | npx wrangler secret put MASTER_KEY

# ключи провайдеров — можно задать здесь или потом командами /key в боте
npx wrangler secret put PACKET_API_KEY
npx wrangler secret put NVIDIA_API_KEY
```

`WEBHOOK_SECRET` и `MASTER_KEY` сохраните в надёжном месте: первый нужен для
`/setup`, второй — чтобы расшифровывать уже сохранённые ключи. Если
`MASTER_KEY` не задан, ключ выводится из токена бота (работает, но хуже).

## 4. Переменные в `wrangler.toml`

```toml
[vars]
DEFAULT_PROVIDER = "packet"        # packet | nvidia
ADMIN_USER_ID = ""                 # ваш Telegram ID (узнать: /whoami)
ADMIN_USERNAME = ""                # запасной вариант, если ID ещё не знаете
ALLOWED_USERS = ""                 # доп. пользователи через запятую
LLM_TIMEOUT_MS = "180000"          # таймаут одного сегмента генерации
BOT_TZ = "Europe/Moscow"           # часовой пояс меток времени в промпте
```

Если админ ещё не задан, бот никого не пустит, но ответит на `/whoami` — так
можно узнать свой ID и вписать его.

## 5. Деплой

```bash
npm run deploy
```

Первый деплой может спросить про `workers.dev`-поддомен. В неинтерактивном
режиме его можно зарегистрировать через API:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/workers/subdomain" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"subdomain":"ваше-имя"}'
```

## 6. Вебхук

Откройте в браузере:

```
https://tg-llm-bot.<ваш-поддомен>.workers.dev/setup?secret=<WEBHOOK_SECRET>
```

Скрипт ставит вебхук и меню команд. Повторный вызов безопасен. В ответе должно
быть `"ok": true` и `"setWebhook": {"ok": true}`.

Затем напишите боту `/start` и `/whoami`.

## 6.1. Форум-группа с темами

1. @BotFather → `/setprivacy` → **Disable**. Без этого бот не видит обычные
   сообщения в группе. После смены privacy обязательно вызовите `/setup` ещё раз.
2. Добавьте бота в супергруппу и выдайте админку с правом **Manage topics**.
3. В группе: **Settings → Topics** → включить.
4. Проверьте настройки:
   `https://<worker>/debug/group?chat=<id группы>&secret=<WEBHOOK_SECRET>`.
   В ответе должны быть `privacy_ok: true`, `topics_ok: true`, `admin_ok: true`.
5. В General напишите `/new Тест` — бот создаст тему и привяжет к ней диалог.

После деплоя новой схемы примените миграцию D1 (см. раздел «Хранилище»):

```bash
npx wrangler d1 migrations apply tg-llm-bot --remote
```

Миграция создаёт таблицу `dialog_threads`. Если применить её нельзя (у токена
нет `D1 → Edit`), воркер создаст эту таблицу лениво при первом обращении;
миграция идемпотентна и позже просто отметится как применённая.

## 7. Первая настройка в чате

```
/model            выбрать модель
/ping packet      проверить ключ и связь
/think off        размышления выключены (рекомендуется по умолчанию)
/maxout 8192      потолок ответа (админ)
```

## Автоматический деплой из GitHub Actions

В репозитории есть `.github/workflows/deploy.yml`. Добавьте секреты:

| Секрет | Где взять |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Dashboard → My Profile → API Tokens → Custom token |
| `CLOUDFLARE_ACCOUNT_ID` | Workers & Pages → справа в панели |

Права токена:

- Account → Workers Scripts → Edit
- Account → Workers KV Storage → Edit
- Account → Account Settings → Read

`D1 → Edit` для деплоя не нужен, но понадобится вашему локальному OAuth-входу
или отдельному токену для ручных миграций.

После этого каждый push в `main` будет проверять типы и деплоить.

Миграции D1 в CI не применяются автоматически: у токена деплоя нет права
`D1 → Edit`. Схему применяйте вручную перед деплоем, если менялись файлы в
`migrations/`:

```bash
npx wrangler d1 migrations apply tg-llm-bot --remote
```

Если хотите автоматизировать это в CI, добавьте отдельный секрет с токеном,
у которого есть `D1 → Edit`, и шаг `wrangler d1 migrations apply` перед деплоем.

### Типичная ошибка CI

```
In a non-interactive environment, it's necessary to set a
CLOUDFLARE_API_TOKEN environment variable for wrangler to work
```

Значит секрета нет (или имя другое). В CI нет браузера, поэтому OAuth-вход
невозможен — нужен именно API-токен.

Проверить, какие секреты заданы:

```bash
curl -H "Authorization: Bearer $GITHUB_TOKEN" \
  https://api.github.com/repos/<owner>/<repo>/actions/secrets
```

Добавить секрет из терминала:

```bash
npm i -D libsodium-wrappers
GITHUB_TOKEN=<gh-токен> node scripts/gh-secret.mjs CLOUDFLARE_ACCOUNT_ID <account-id>
GITHUB_TOKEN=<gh-токен> node scripts/gh-secret.mjs CLOUDFLARE_API_TOKEN <cf-токен>
```

Права токена: Account → Workers Scripts → Edit, Account → Workers KV
Storage → Edit, Account → D1 → Edit, Account → Account Settings → Read.

## Локальная разработка

```bash
cp .dev.vars.example .dev.vars
# заполнить TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET, ключи
npx wrangler d1 migrations apply tg-llm-bot --local
npm run dev
```

Локальный вебхук Telegram не увидит без туннеля, поэтому проще посылать апдейты
curl-ом:

```bash
curl -X POST http://localhost:8787/webhook \
  -H 'x-telegram-bot-api-secret-token: <WEBHOOK_SECRET>' \
  -H 'content-type: application/json' \
  -d '{"update_id":1,"message":{"message_id":1,"from":{"id":1},"chat":{"id":1,"type":"private"},"date":1,"text":"/status"}}'
```

## Диагностика в проде

Эндпоинты требуют `WEBHOOK_SECRET`:

| Запрос | Что показывает |
|---|---|
| `/debug/state?chat=<id>&thread=<id>` | провайдер, модель, зрение, лимиты, диалог (читает D1) |
| `/debug/provider?provider=nvidia` | доступность API из воркера, статус, cf-ray |
| `/debug/vision?provider=nvidia` | полный круг: картинка → модель → ответ |
| `/debug/group?chat=<id>` | форум: privacy, topics, права бота на Manage topics |
| `/debug/runner?chat=<id>&thread=<id>` | очередь генерации (для темы — с thread) |

```bash
curl "https://tg-llm-bot.<sub>.workers.dev/debug/state?secret=$WH&chat=12345"
```

## Бэкап

Перед удалением старых KV-ключей и перед рискованными миграциями:

```bash
# схема + данные D1 в SQL
npx wrangler d1 export tg-llm-bot --remote --output "backup-d1-$(date +%F).sql"

# восстановление (осторожно: перезапишет данные)
npx wrangler d1 execute tg-llm-bot --remote --file="backup-d1-2026-12-05.sql"
```

KV-снимок делается из Dashboard (Workers KV → STATE) или через API: выгрузите
ключи `user:`, `dlg:`, `chat:`, `access:`, `key:`, `vision:` в JSON и сохраните
вне репозитория. После проверки D1 эти ключи можно удалить; `models:`, `rl:*`,
`ws:`, `wp:` и `img:` остаются рабочими.

## Миграция KV → D1

Первое обращение к чату переносит его из KV в D1 и ставит отметку в
`kv_migrations`; повторно данные не импортируются. Проверка:

```bash
# те же provider/model/thinking/limits/dialog, что были в KV
curl ".../debug/state?secret=$WH&chat=<admin_id>"
curl ".../debug/runner?secret=$WH&chat=<admin_id>"
```

Если после деплоя ошибка D1 — откатите Worker (`npx wrangler rollback`), KV ещё
на месте. Удаляйте KV-ключи только после успешной проверки истории, лимитов,
размышлений и картинок.

## Согласованность

D1 строго консистентна, поэтому смена модели/диалога видна сразу. KV остаётся
только для кэшей и антиспама: там допустима задержка до 60 секунд, на поведение
чата это не влияет.

## Поиск в интернете (необязательно)

По умолчанию работает Bing без ключей. Для официального поиска Google:

1. https://developers.google.com/custom-search/v1/overview — получить API key;
2. https://programmablesearchengine.google.com/ — создать поисковое ядро, взять CX;
3. задать секреты:

```bash
npx wrangler secret put GOOGLE_CSE_KEY
npx wrangler secret put GOOGLE_CSE_CX
```

Бесплатно 100 запросов в день.

## Частые проблемы

| Симптом | Причина | Что делать |
|---|---|---|
| Бот молчит после `/start` | админ не задан | `/whoami`, вписать ID в `ADMIN_USER_ID` |
| `chat not found` при `setMyCommands` | с ботом ещё не начинали диалог | нажать Start |
| `403 Attention Required` от провайдера | провайдер режет IP-пул Cloudflare (бывает у packet.ai) | переключиться на `/provider nvidia` или свой релей |
| Бот не видит картинку | выбранная модель текстовая | `/vision` покажет список подходящих |
| Пустой ответ модели | бюджет ушёл на «размышления» | `/think off` |
| Ответ обрезан | упёрлись в `maxout` | поднять `/maxout` или написать «продолжи» |
| `can't parse entities` | неподдерживаемая разметка | бот сам откатывается на текст; сообщите пример |
| Webhook 401 в логах Telegram | не совпадает `WEBHOOK_SECRET` | перевыпустить секрет и вызвать `/setup` |
