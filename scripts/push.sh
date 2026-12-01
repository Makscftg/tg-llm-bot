#!/usr/bin/env bash
# Отправка кода в GitHub.
#   GITHUB_TOKEN=... ./scripts/push.sh ["сообщение коммита"]
#
# Токен нужен с правом Contents: Read and write на repo Makscftg/tg-llm-bot
# (fine-grained) либо classic с scope repo.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${GITHUB_TOKEN:?не задан GITHUB_TOKEN}"

REPO="${REPO:-Makscftg/tg-llm-bot}"
MSG="${1:-Update}"

if [ ! -d .git ]; then
  git init -q -b main
fi

git add -A
if ! git diff --cached --quiet; then
  git -c user.name="tg-llm-bot" -c user.email="bot@users.noreply.github.com" commit -q -m "$MSG"
fi

git push "https://x-access-token:${GITHUB_TOKEN}@github.com/${REPO}.git" HEAD:main
echo "✓ отправлено: https://github.com/${REPO}"
