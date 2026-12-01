import type { Env, ToolSpec } from './types'

/**
 * Навыки = function calling. Каждый навык описывает себя схемой и умеет
 * выполняться. Модель сама решает, когда его позвать.
 *
 * Чтобы добавить навык:
 *   1. описать объект Skill и положить в SKILLS;
 *   2. всё — цикл вызова инструментов в bot.ts подхватит его автоматически.
 *
 * Пример:
 *   {
 *     name: 'get_time',
 *     description: 'Текущее время в указанном часовом поясе',
 *     parameters: {
 *       type: 'object',
 *       properties: { tz: { type: 'string' } },
 *       required: ['tz'],
 *     },
 *     async run(args) { return new Date().toLocaleString('ru-RU', { timeZone: String(args.tz) }) },
 *   }
 */
export interface SkillContext {
  env: Env
  chatId: number
  userId: number
}

export interface Skill {
  name: string
  description: string
  parameters: Record<string, unknown>
  run(args: Record<string, unknown>, ctx: SkillContext): Promise<string>
}

export const SKILLS: Skill[] = [
  // сюда добавляются навыки
]

export function toolSpecs(): ToolSpec[] {
  return SKILLS.map((s) => ({
    type: 'function' as const,
    function: { name: s.name, description: s.description, parameters: s.parameters },
  }))
}

export function findSkill(name: string): Skill | undefined {
  return SKILLS.find((s) => s.name === name)
}
