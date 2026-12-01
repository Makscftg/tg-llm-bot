#!/usr/bin/env node
/**
 * Загружает секреты в GitHub Actions.
 *
 *   GITHUB_TOKEN=... node scripts/gh-secret.mjs CLOUDFLARE_API_TOKEN <значение>
 *   GITHUB_TOKEN=... node scripts/gh-secret.mjs --from-env CLOUDFLARE_ACCOUNT_ID
 *
 * Значение шифруется открытым ключом репозитория через libsodium
 * (crypto_box_seal) — так требует GitHub.
 */

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const sodium = require('libsodium-wrappers')

const REPO = process.env.REPO || 'Makscftg/tg-llm-bot'
const TOKEN = process.env.GITHUB_TOKEN
if (!TOKEN) {
  console.error('не задан GITHUB_TOKEN')
  process.exit(1)
}

const [first, second] = process.argv.slice(2)
const fromEnv = first === '--from-env'
const name = fromEnv ? second : first
const value = fromEnv ? process.env[second] : second

if (!name || !value) {
  console.error('использование: gh-secret.mjs <ИМЯ> <значение> | --from-env <ИМЯ>')
  process.exit(1)
}

const api = (path, init = {}) =>
  fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'tg-llm-bot',
      ...(init.headers ?? {}),
    },
  })

await sodium.ready

const keyRes = await api(`/repos/${REPO}/actions/secrets/public-key`)
if (!keyRes.ok) {
  console.error('не удалось получить ключ репозитория:', keyRes.status, await keyRes.text())
  process.exit(1)
}
const { key, key_id: keyId } = await keyRes.json()

const publicKey = sodium.from_base64(key, sodium.base64_variants.ORIGINAL)
const sealed = sodium.crypto_box_seal(value, publicKey)
const encrypted_value = sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL)

const put = await api(`/repos/${REPO}/actions/secrets/${name}`, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ encrypted_value, key_id: keyId }),
})

if (!put.ok) {
  console.error('ошибка:', put.status, await put.text())
  process.exit(1)
}

console.log(`✓ секрет ${name} загружен в ${REPO}`)
