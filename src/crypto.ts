/**
 * AES-GCM для ключей провайдеров: в KV кладём только {iv, ct}.
 * Мастер-ключ живёт в Worker Secret и никогда не попадает в KV.
 */

const enc = new TextEncoder()

function toB64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!)
  return btoa(s)
}

function fromB64(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** MASTER_KEY ожидается как base64 от 32 байт; иначе берём SHA-256 от строки. */
async function deriveKey(master: string): Promise<CryptoKey> {
  let raw: Uint8Array
  try {
    const decoded = fromB64(master)
    raw = decoded.length === 32 ? decoded : new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(master)))
  } catch {
    raw = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(master)))
  }
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

export interface Sealed {
  iv: string
  ct: string
}

export async function seal(master: string, plaintext: string): Promise<Sealed> {
  const key = await deriveKey(master)
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const buf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext))
  return { iv: toB64(iv), ct: toB64(new Uint8Array(buf)) }
}

export async function open(master: string, sealed: Sealed): Promise<string> {
  const key = await deriveKey(master)
  const buf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromB64(sealed.iv) as unknown as BufferSource },
    key,
    fromB64(sealed.ct) as unknown as BufferSource,
  )
  return new TextDecoder().decode(buf)
}
