/**
 * Пропускной пункт для провайдеров с жёстким лимитом запросов.
 *
 * NVIDIA NIM отдаёт ~40 запросов в минуту, поэтому между стартами держим
 * не меньше 1 секунды. Один экземпляр на провайдера (idFromName), DO
 * однопоточный — получается честная очередь без гонок, в отличие от KV.
 */
export class Limiter {
  /** Время, раньше которого следующий запрос не стартует */
  private next = 0

  constructor(private state: DurableObjectState) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)

    if (url.pathname === '/reset') {
      this.next = 0
      return new Response('reset')
    }

    let interval = 1000
    let maxWait = 60_000
    try {
      const body = (await req.json()) as { interval?: number; maxWait?: number }
      if (typeof body.interval === 'number') interval = Math.max(0, body.interval)
      if (typeof body.maxWait === 'number') maxWait = body.maxWait
    } catch {
      /* дефолты */
    }

    const now = Date.now()
    const slot = Math.max(now, this.next)

    if (slot - now > maxWait) {
      return new Response(JSON.stringify({ ok: false, waitMs: slot - now }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    }

    this.next = slot + interval

    if (slot > now) {
      await new Promise((resolve) => setTimeout(resolve, slot - now))
    }

    return new Response(JSON.stringify({ ok: true, waited: slot - now }), {
      headers: { 'content-type': 'application/json' },
    })
  }
}

export function limiterInterval(provider: string): number {
  // NVIDIA: 40 запросов/мин. 1.6 с = 37.5/мин — запас на сегменты и повторы
  if (provider === 'nvidia') return 1600
  return 0
}
