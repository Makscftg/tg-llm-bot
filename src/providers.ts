import type { Env } from './types'

export interface ProviderDef {
  id: string
  label: string
  /** OpenAI-совместимый base URL, включает /v1 */
  baseUrl: string
  /** Имя переменной окружения с ключом по умолчанию */
  keyEnv: 'PACKET_API_KEY' | 'NVIDIA_API_KEY'
  defaultModel: string
  /** Подстроки идентификаторов, которые считаем бесплатными (для пометки 🆓) */
  freeHints: string[]
}

/**
 * Оба провайдера — OpenAI-совместимые, поэтому один адаптер.
 * Добавление нового: строка в этом объекте + ключ в Env.
 */
export function getProviders(env: Env): Record<string, ProviderDef> {
  return {
    packet: {
      id: 'packet',
      label: 'packet.ai',
      baseUrl: (env.PACKET_BASE_URL || 'https://api.packet.ai/v1').replace(/\/+$/, ''),
      keyEnv: 'PACKET_API_KEY',
      defaultModel: env.PACKET_DEFAULT_MODEL || 'deepseek-ai-deepseek-v4-1-flash-1017',
      freeHints: [],
    },
    nvidia: {
      id: 'nvidia',
      label: 'NVIDIA NIM',
      baseUrl: (env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1').replace(/\/+$/, ''),
      keyEnv: 'NVIDIA_API_KEY',
      // vision + tools + размышления; бесплатна в пределах 40 запросов/мин
      defaultModel: env.NVIDIA_DEFAULT_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      freeHints: [],
    },
  }
}

/**
 * Каталог NVIDIA смешивает чат-модели со служебными (embedding, safety,
 * детекторы). В /model их показывать бессмысленно — они не отвечают текстом.
 */
export function isChatModel(modelId: string): boolean {
  const id = modelId.toLowerCase()
  const service = /(embed|rerank|guard|safety|moderat|detector|calibration|gliner|nvclip|nemoguard|riva-translate|topic-control|pii)/i
  return !service.test(id)
}

/**
 * Провайдеры без метаданных (NVIDIA NIM) не сообщают возможности модели.
 * Определяем по имени — известные vision-семейства.
 */
export function visionByName(modelId: string): boolean | undefined {
  const id = modelId.toLowerCase()
  if (/(vision|llava|vila|vl-|qwen2-vl|qwen2\.5-vl|internvl|cosmos-reason|phi-3\.5-vision|llama-3\.2-\d+b-vision|paligemma|idefics|pixtral|molmo|gemma-3)/.test(id)) {
    return true
  }
  if (/(deepseek-r1|deepseek-v4|minimax|^qwen-qwen2-5-1-5b)/.test(id)) return false
  return undefined
}

export function isFreeModel(p: ProviderDef, modelId: string): boolean {
  return p.freeHints.some((h) => modelId.includes(h))
}
