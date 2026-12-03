import type { PassiveLatency } from './passive-latency'

let active: { prefix: string; gate: PassiveLatency; backoff(delay?: number): void } | undefined
export const isForegroundOnline = () => typeof document !== 'undefined' && typeof navigator !== 'undefined' &&
  document.visibilityState === 'visible' && navigator.onLine

export function observeOrganizationLatency(organization: string, gate: PassiveLatency, cancel: () => void, backoff: (delay?: number) => void) {
  const observation = { prefix: `/api/v1/orgs/${encodeURIComponent(organization)}/`, gate, backoff }
  active = observation
  const reset = () => { gate.reset(); cancel() }
  if (typeof window === 'undefined') return () => { if (active === observation) active = undefined; reset() }
  // Use only the change event. Link type, RTT and other estimates are deliberately unused.
  const connection = 'connection' in navigator && navigator.connection instanceof EventTarget ? navigator.connection : undefined
  window.addEventListener('offline', reset)
  window.addEventListener('online', reset)
  document.addEventListener('visibilitychange', reset)
  connection?.addEventListener('change', reset)
  return () => {
    if (active === observation) active = undefined
    window.removeEventListener('offline', reset)
    window.removeEventListener('online', reset)
    document.removeEventListener('visibilitychange', reset)
    connection?.removeEventListener('change', reset)
    reset()
  }
}

export function startLatencySample(path: string, init: RequestInit) {
  const observation = active
  // no-store bypasses the browser HTTP cache. A controlling worker can still synthesize a response.
  if (!observation || typeof document === 'undefined' || !path.startsWith(observation.prefix) ||
    init.cache !== 'no-store' || (init.method !== undefined && init.method !== 'GET') ||
    init.signal?.aborted || !isForegroundOnline() || navigator.serviceWorker?.controller) return
  const epoch = observation.gate.epoch
  const started = performance.now()
  return (response: Response, retryAfter?: number) => {
    const headers = performance.now()
    if (response.type !== 'basic' || response.redirected ||
      response.url !== new URL(path, location.origin).href || init.signal?.aborted) return
    if (response.status === 503 && active === observation && observation.gate.epoch === epoch) observation.backoff(retryAfter)
    if (!response.ok) return
    return () => {
      if (active === observation && !init.signal?.aborted && isForegroundOnline()) {
        observation.gate.observe(epoch, headers, headers - started)
      }
    }
  }
}
