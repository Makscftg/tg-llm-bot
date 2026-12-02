import type { Env } from './types'

/**
 * Расшифровка голоса через Workers AI (Whisper).
 *
 * Telegram присылает голосовые как OGG/Opus. Whisper в Workers AI принимает
 * аудио массивом байт и сам разбирает контейнер, поэтому конвертация не нужна.
 */

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(out)
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export class VoiceError extends Error {}

export interface Transcription {
  text: string
  /** Язык, если модель его вернула */
  language?: string
  ms: number
}

const WHISPER_MODEL = '@cf/openai/whisper'
const MAX_AUDIO_BYTES = 8 * 1024 * 1024

export async function transcribeAudio(
  env: Env,
  fileId: string,
  fetcher: (env: Env, fileId: string) => Promise<{ bytes: Uint8Array } | { error: string }>,
): Promise<Transcription> {
  const t0 = Date.now()

  const file = await fetcher(env, fileId)
  if ('error' in file) throw new VoiceError(`не удалось скачать голосовое: ${file.error}`)

  if (file.bytes.length === 0) throw new VoiceError('Telegram вернул пустой файл')
  if (file.bytes.length > MAX_AUDIO_BYTES) {
    throw new VoiceError(`аудио слишком большое (${Math.round(file.bytes.length / 1024 / 1024)} МБ)`)
  }

  // Whisper принимает либо массив байт, либо base64-строку.
  // Пробуем массив, при отказе — base64 (разные версии рантайма ведут себя по-разному).
  let res: { text?: string; transcription?: string; language?: string }
  try {
    res = (await env.AI.run(WHISPER_MODEL, {
      audio: Array.from(file.bytes),
    })) as typeof res
  } catch (first) {
    try {
      // тип биндинга описывает только массив, но рантайм принимает и base64
      res = (await env.AI.run(WHISPER_MODEL, {
        audio: bytesToBase64(file.bytes),
      } as never)) as typeof res
    } catch (second) {
      throw new VoiceError(
        `Whisper не принял аудио: ${(second as Error).message || (first as Error).message}`,
      )
    }
  }

  const text = (res?.text ?? res?.transcription ?? '').trim()
  if (!text) throw new VoiceError('речь не распознана — возможно, тишина или очень тихая запись')

  return { text, language: res?.language, ms: Date.now() - t0 }
}
