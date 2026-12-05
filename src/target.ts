/**
 * Куда отвечать: чат и, если это форум-супергруппа, конкретная тема.
 *
 * Telegram принимает `message_thread_id` только в создающих вызовах
 * (sendMessage, sendDocument, sendChatAction). Правки и удаление работают
 * по message_id и тему не требуют.
 */
export interface SendTarget {
  chatId: number
  threadId?: number
}

export function targetOf(chatId: number, threadId?: number): SendTarget {
  return typeof threadId === 'number' && Number.isFinite(threadId) && threadId > 0
    ? { chatId, threadId }
    : { chatId }
}

export function threadIdOf(message?: { message_thread_id?: number }): number | undefined {
  const id = message?.message_thread_id
  return typeof id === 'number' && Number.isFinite(id) && id > 0 ? id : undefined
}

/**
 * Ключ Durable Object. Личка остаётся `chatId` (совместимо со старыми
 * очередями), у каждого топика — своя очередь.
 */
export function runnerKey(chatId: number, threadId?: number): string {
  return typeof threadId === 'number' && threadId > 0 ? `${chatId}:${threadId}` : String(chatId)
}
