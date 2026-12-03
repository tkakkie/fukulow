export type TimelineReadReason = 'normal' | 'speculative' | 'pagination' | 'invalidation recovery' | 'startup'

export type PrefetchEvidence =
  | { kind: 'request'; path: string; reason: TimelineReadReason; state: 'started' | 'completed' | 'aborted'; id: number }
  | { kind: 'gate'; status: 'qualified' | 'fast' | 'unknown' }
  | { kind: 'claim' | 'invalidated' | 'commit' }

export function prefetchEvidence() {
  return (globalThis as typeof globalThis & { __fukulowPrefetchEvidence?: (event: PrefetchEvidence) => void }).__fukulowPrefetchEvidence
}
