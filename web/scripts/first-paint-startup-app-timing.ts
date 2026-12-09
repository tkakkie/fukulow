import type { ProxyRequest } from './first-paint-startup-fault.ts'
import type { StartupProxyTiming } from './first-paint-startup-proxy-timing.ts'

type Handler = NonNullable<StartupProxyTiming['appHandler']>

export function attachStartupAppTimings(
  requests: ProxyRequest[], ids: ReadonlyMap<number, string>, readLogs: () => string,
) {
  const candidates = new Map<string, ProxyRequest[]>()
  for (const request of requests) {
    const timing = request.timing
    if (timing?.appLogKey === undefined) continue
    const id = ids.get(timing.appLogKey)
    delete timing.appLogKey
    timing.appHandler = { coverage: 'unavailable' }
    if (!id) continue
    const matches = candidates.get(id) ?? []
    matches.push(request)
    candidates.set(id, matches)
  }
  if (!candidates.size) return
  let logs: string
  try { logs = readLogs() } catch { return }
  const matches = new Map<string, Handler>()
  for (const line of logs.split('\n')) {
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.target !== 'fukulow' || event.fields?.event !== 'http_completed' || event.span?.name !== 'http_request') continue
    const { request_id: id, method, status, duration_ms: ms } = event.span
    const requests = candidates.get(id)
    if (!requests) continue
    const [request] = requests
    if (requests.length !== 1 || matches.has(id)) {
      matches.set(id, { coverage: 'ambiguous' })
    } else if (request.method === method && request.timing?.upstreamStatus === status && Number.isFinite(ms) && ms >= 0) {
      matches.set(id, { coverage: 'measured', durationMs: ms })
    } else {
      matches.set(id, { coverage: 'unavailable' })
    }
  }
  for (const [id, entries] of candidates) {
    for (const { timing } of entries) {
      if (timing) timing.appHandler = entries.length > 1 ? { coverage: 'ambiguous' } :
        matches.get(id) ?? { coverage: 'unavailable' }
    }
  }
}
