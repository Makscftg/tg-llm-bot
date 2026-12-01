#!/usr/bin/env bash
# Разворачивает бота на Cloudflare Workers.
# Запускать из корня проекта: ./scripts/deploy.sh
#
# Нужны переменные окружения:
#   CLOUDFLARE_API_TOKEN   — токен (Workers Scripts: Edit, Workers KV Storage: Edit, Account Settings: Read)
#   CLOUDFLARE_ACCOUNT_ID  — ID аккаунта (или токен сам его отдаст при Account Settings: Read)
#   TELEGRAM_BOT_TOKEN     — от @BotFather
#   WEBHOOK_SECRET         — случайная строка (сгенерируется, если пусто)
#   MASTER_KEY             — base64 32 байта (сгенерируется, если пусто)
#   ADMIN_USER_ID          — Telegram ID админа (необязательно при первом деплое)
#   PACKET_API_KEY, NVIDIA_API_KEY — необязательно

set -euo pipefail
cd "$(dirname "$0")/.."

need() {
  if [ -z "${!1:-}" ]; then
    echo "✗ не задана переменная $1" >&2
    exit 1
  fi
}

need CLOUDFLARE_API_TOKEN
need TELEGRAM_BOT_TOKEN

WEBHOOK_SECRET="${WEBHOOK_SECRET:-$(openssl rand -hex 24)}"
MASTER_KEY="${MASTER_KEY:-$(openssl rand -base64 32)}"

echo "→ проверяю токен Cloudflare"
npx wrangler whoami >/dev/null

# --- KV namespace: создаём только если в wrangler.toml всё ещё заглушка ---
if grep -q 'REPLACE_WITH_KV_NAMESPACE_ID' wrangler.toml; then
  echo "→ создаю KV namespace STATE"
  out=$(npx wrangler kv namespace create STATE 2>&1)
  echo "$out"
  id=$(printf '%s\n' "$out" | grep -oE 'id = "[a-f0-9]{32}"' | head -1 | cut -d'"' -f2)
  if [ -z "$id" ]; then
    echo "✗ не удалось разобрать id namespace из вывода wrangler" >&2
    exit 1
  fi
  python3 - "$id" <<'PY'
import sys, re
nsid = sys.argv[1]
p = 'wrangler.toml'
s = open(p).read()
s = s.replace('REPLACE_WITH_KV_NAMESPACE_ID', nsid)
open(p, 'w').write(s)
PY
  echo "✓ KV namespace: $id"
else
  echo "→ KV namespace уже прописан, пропускаю"
fi

# --- секреты ---
put_secret() {
  local name="$1" value="${2:-}"
  if [ -z "$value" ]; then return 0; fi
  echo "→ secret $name"
  printf '%s' "$value" | npx wrangler secret put "$name" >/dev/null
}

put_secret TELEGRAM_BOT_TOKEN "$TELEGRAM_BOT_TOKEN"
put_secret WEBHOOK_SECRET "$WEBHOOK_SECRET"
put_secret MASTER_KEY "$MASTER_KEY"
put_secret PACKET_API_KEY "${PACKET_API_KEY:-}"
put_secret NVIDIA_API_KEY "${NVIDIA_API_KEY:-}"

# --- переменные из wrangler.toml обновляем, если заданы ---
if [ -n "${ADMIN_USER_ID:-}" ]; then
  sed -i "s|^ADMIN_USER_ID = \".*\"|ADMIN_USER_ID = \"${ADMIN_USER_ID}\"|" wrangler.toml
  echo "→ админ: $ADMIN_USER_ID"
fi

# --- деплой ---
echo "→ deploy"
npx wrangler deploy 2>&1 | tee /tmp/tg-llm-bot-deploy.log
url=$(grep -oE 'https://[a-zA-Z0-9._-]+\.workers\.dev' /tmp/tg-llm-bot-deploy.log | head -1)

if [ -z "$url" ]; then
  echo "⚠ URL воркера не найден в выводе. Откройте dashboard или возьмите из предыдущего деплоя."
else
  echo "→ привязываю вебхук: $url"
  curl -fsS "$url/setup?secret=$WEBHOOK_SECRET" | head -c 800
  echo
  echo "✓ готово: $url"
fi
