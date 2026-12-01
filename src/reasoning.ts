/**
 * Уровни «размышлений» у разных моделей — разные рычаги:
 *
 *  - vLLM / DeepSeek / Qwen на packet.ai — chat_template_kwargs.enable_thinking + thinking_budget
 *  - OpenAI-совместимые reasoning-модели — reasoning_effort (low/medium/high)
 *  - модели без поддержки — параметр не отправляем вовсе, иначе 400
 *
 * Реестр по модели, а не по провайдеру: у одного провайдера бывают разные модели.
 */

export type ThinkLevel = 'off' | 'low' | 'medium' | 'high'

export const THINK_LEVELS: ThinkLevel[] = ['off', 'low', 'medium', 'high']

export interface ReasoningKnob {
  kind: 'chat_template' | 'effort' | 'none'
  /** Подсказка в /think, если у модели нет уровней */
  note?: string
}

export function reasoningKnob(provider: string, model: string): ReasoningKnob {
  if (provider === 'packet') {
    if (/deepseek|qwen|minimax/i.test(model)) return { kind: 'chat_template' }
    return { kind: 'none', note: 'модель не поддерживает управление размышлениями' }
  }

  if (provider === 'nvidia') {
    // DeepSeek-R1 на NIM думает всегда, параметров выключения нет
    if (/deepseek-r1/i.test(model)) {
      return { kind: 'none', note: 'эта модель думает всегда, уровень не настраивается' }
    }
    // Проверено на nemotron-3.5: enable_thinking и thinking_budget работают
    if (/nemotron|gpt-oss/i.test(model)) return { kind: 'chat_template' }
    return { kind: 'none' }
  }

  return { kind: 'none' }
}

/** Бюджет «размышлений» по умолчанию, токены */
export const BUDGETS: Record<Exclude<ThinkLevel, 'off'>, number> = {
  low: 512,
  medium: 2_048,
  high: 8_192,
}

export type ThinkBudgets = Partial<Record<Exclude<ThinkLevel, 'off'>, number>>

/** Сколько токенов реально уйдёт на размышления: ручной бюджет или дефолт. */
export function effectiveBudget(
  level: Exclude<ThinkLevel, 'off'>,
  maxOut: number,
  budgets?: ThinkBudgets,
): number {
  const configured = Number(budgets?.[level] ?? BUDGETS[level])
  const base =
    Number.isFinite(configured) && configured >= 256 ? configured : BUDGETS[level]

  // Бюджет обязан быть меньше общего потолка, иначе content придёт пустым
  return Math.min(base, Math.max(512, maxOut - 512))
}

export interface ReasoningOptions {
  level: ThinkLevel
  /** Потолок ответа: бюджет размышлений обязан быть меньше него */
  maxOut: number
  /** Ручные бюджеты по уровням (админ может переопределить) */
  budgets?: ThinkBudgets
}

/**
 * Дополнительные поля тела запроса. Возвращает {} — если модель не умеет
 * или выбран уровень off.
 */
export function reasoningParams(
  provider: string,
  model: string,
  opts: ReasoningOptions,
): Record<string, unknown> {
  const knob = reasoningKnob(provider, model)
  const { level, maxOut } = opts

  const safeLevel: ThinkLevel = THINK_LEVELS.includes(level) ? level : 'off'

  if (knob.kind === 'chat_template') {
    if (safeLevel === 'off') {
      // Не «оставляем по умолчанию», а именно выключаем: бюджет токенов
      // иначе уходит на reasoning_content, и content приходит пустым.
      return { chat_template_kwargs: { enable_thinking: false } }
    }
    const budget = effectiveBudget(safeLevel as Exclude<ThinkLevel, 'off'>, maxOut, opts.budgets)
    return { chat_template_kwargs: { enable_thinking: true, thinking_budget: budget } }
  }

  if (knob.kind === 'effort' && safeLevel !== 'off') {
    return { reasoning_effort: safeLevel }
  }

  return {}
}

export function thinkingEnabled(provider: string, model: string, level: ThinkLevel): boolean {
  const knob = reasoningKnob(provider, model)
  if (knob.kind === 'none') return false
  return level !== 'off'
}

/** Короткая метка для /status */
export function thinkLabel(provider: string, model: string, level: ThinkLevel): string {
  const knob = reasoningKnob(provider, model)
  if (knob.kind === 'none') return `нет (${knob.note ?? 'не поддерживается'})`
  if (level === 'off') return 'выключены'
  if (knob.kind === 'effort') return `${level} (reasoning_effort)`
  return level
}
