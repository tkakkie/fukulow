export type TimelineReadReason = 'normal' | 'speculative' | 'pagination' | 'invalidation recovery' | 'startup'

export type PrefetchPurpose = 'ordinary' | 'speculative' | 'probe'
export type PendingPrefetchWork = {
  timers: number
  callbacks: number
  queuedFetches: number
  inFlight: number
}

export type PrefetchEvidence =
  | { kind: 'request'; path: string; reason: TimelineReadReason; state: 'started'; id: number; purpose: PrefetchPurpose }
  | { kind: 'request'; path: string; reason: TimelineReadReason; state: 'completed' | 'aborted'; id: number }
  | { kind: 'controller'; pending(channel: string): PendingPrefetchWork }
  | { kind: 'gate'; status: 'qualified' | 'fast' | 'unknown' }
  | { kind: 'claim' | 'invalidated' | 'commit' }

export function prefetchEvidence() {
  return (globalThis as typeof globalThis & {
    __fukulowPrefetchEvidence?: (event: PrefetchEvidence, request?: RequestInit) => void
  }).__fukulowPrefetchEvidence
}

let requestId = 0

export function tracePrefetchRequest(path: string, init: RequestInit, reason: TimelineReadReason = 'normal') {
  const trace = (init.method === undefined || init.method === 'GET') && prefetchEvidence()
  if (!trace) return
  const id = ++requestId
  const request: RequestInit = { credentials: 'same-origin', ...init }
  trace({ kind: 'request', id, path, reason, state: 'started',
    purpose: reason === 'speculative' ? 'speculative' : 'ordinary' }, request)
  return {
    request,
    settle: () => trace({ kind: 'request', id, path, reason, state: init.signal?.aborted ? 'aborted' : 'completed' }),
  }
}
