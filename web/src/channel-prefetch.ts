import { isChannelDenial, isOrganizationUnavailable, type Result, type TimelinePage } from './api'
import type { InitialRead } from './initial-timeline'
import type { PassiveLatency } from './passive-latency'
import { prefetchEvidence } from './prefetch-evidence'

const INTENT_EXPIRY_MS = 3_000
const OVERLOAD_BACKOFF_MS = 1_000

// A retired Organization's transport can settle after its replacement is installed.
let speculativeTransportInFlight = false

export type ChannelPrefetchRead = InitialRead<TimelinePage> & {
  current(): boolean
  onDiscard(callback: () => void): void
  finish(): void
}
type Slot = {
  channel: string
  abort: AbortController
  expires: number
  timer: ReturnType<typeof setTimeout>
  valid(result?: Result<TimelinePage>): boolean
  selected: boolean
  claimed: boolean
  completed?: Result<TimelinePage>
  deliver?: (result?: Result<TimelinePage>) => void
  onDiscard?: () => void
}

/** Owns the private page and the single speculative transport until confirmation. */
export function createChannelPrefetch({
  gate, load, now = () => performance.now(),
}: {
  gate: PassiveLatency
  load(channel: string, generation: string, signal: AbortSignal): Promise<Result<TimelinePage>>
  now?: () => number
}) {
  let slot: Slot | undefined
  let retired = false
  let backoffUntil = 0
  const trace = prefetchEvidence()
  const pending = trace && new Map<Slot, { inFlight: boolean; callbacks: number }>()
  trace?.({ kind: 'controller', pending(channel) {
    const work = { timers: 0, callbacks: 0, queuedFetches: 0, inFlight: 0 }
    // start() either calls load immediately or returns without enqueueing a fetch.
    for (const [entry, observation] of pending ?? []) {
      if (entry.channel !== channel) continue
      work.timers += Number(slot === entry)
      work.callbacks += observation.callbacks + Number(Boolean(entry.deliver)) + Number(Boolean(entry.onDiscard))
      work.inFlight += Number(observation.inFlight)
    }
    return work
  } })

  function release(entry: Slot, reason: 'finished' | 'discarded' = 'discarded') {
    if (slot !== entry) return
    slot = undefined
    clearTimeout(entry.timer)
    entry.completed = undefined
    entry.deliver?.()
    entry.deliver = undefined
    const onDiscard = entry.onDiscard
    entry.onDiscard = undefined
    if (reason !== 'finished') {
      entry.abort.abort()
      prefetchEvidence()?.({ kind: 'invalidated' })
      // Let the caller finish invalidating windows before asking them to recover.
      if (onDiscard) {
        const observation = pending?.get(entry)
        if (observation) observation.callbacks++
        queueMicrotask(() => {
          if (observation) {
            observation.callbacks--
            if (!observation.inFlight) pending?.delete(entry)
          }
          if (!retired) onDiscard()
        })
      }
    }
    const observation = pending?.get(entry)
    if (observation && !observation.inFlight && !observation.callbacks) pending?.delete(entry)
  }
  const current = (entry: Slot, result = entry.completed) =>
    slot === entry && now() < entry.expires && entry.valid(result)

  function backoff(delay = OVERLOAD_BACKOFF_MS) {
    backoffUntil = Math.max(backoffUntil, now() + delay)
  }

  function discard(channel?: string) {
    if (slot && (channel === undefined || slot.channel === channel)) release(slot)
  }
  return {
    qualifies() {
      const status = gate.status()
      prefetchEvidence()?.({ kind: 'gate', status })
      if (status !== 'qualified' && !slot?.selected) discard()
      return status === 'qualified'
    },
    discard, backoff,
    retire() { retired = true; discard() },
    prune() { if (slot && !current(slot)) release(slot) },
    select(channel: string | null) {
      if (!slot) return
      if (slot.channel === channel && current(slot)) slot.selected = true
      else discard()
    },
    start(channel: string, generation: string, valid: Slot['valid']) {
      if (retired || slot?.channel === channel || slot?.selected) return
      discard()
      if (gate.status() !== 'qualified' || speculativeTransportInFlight || now() < backoffUntil || !valid()) return
      const abort = new AbortController()
      const entry: Slot = {
        channel, abort, valid, expires: now() + INTENT_EXPIRY_MS,
        timer: setTimeout(() => release(entry), INTENT_EXPIRY_MS),
        selected: false, claimed: false,
      }
      slot = entry
      const observation = pending && { inFlight: true, callbacks: 0 }
      if (observation) pending.set(entry, observation)
      speculativeTransportInFlight = true
      void (async () => {
        let result: Result<TimelinePage>
        try { result = await load(channel, generation, abort.signal) }
        catch { result = { ok: false, kind: 'network' } }
        if (observation) {
          observation.inFlight = false
          if (slot !== entry && !observation.callbacks) pending?.delete(entry)
        }
        speculativeTransportInFlight = false
        const status = result.ok ? undefined : result.kind === 'http' ? result.status : result.serverStatus
        const retryAfter = result.ok ? undefined : result.retryAfterMs ?? (status === 503 ? OVERLOAD_BACKOFF_MS : undefined)
        if (retryAfter !== undefined) backoff(retryAfter)
        if (!current(entry, result) || (!result.ok && retryAfter === undefined &&
          !isOrganizationUnavailable(result) && !isChannelDenial(result, { statuses: [403, 404] }))) {
          release(entry)
          return
        }
        entry.completed = result
        entry.deliver?.(result)
        entry.deliver = undefined
      })()
      return () => { if (!entry.selected) release(entry) }
    },
    take(channel: string): ChannelPrefetchRead | undefined {
      const entry = slot
      if (!entry || entry.channel !== channel || !entry.selected || entry.claimed) return
      if (!current(entry)) { discard(); return }
      entry.claimed = true
      prefetchEvidence()?.({ kind: 'claim' })
      let waiting: Promise<Result<TimelinePage> | undefined> | undefined
      return {
        get completed() { return entry.completed },
        get result() {
          if (entry.completed) return Promise.resolve(current(entry) ? entry.completed : undefined)
          return waiting ??= current(entry) ? new Promise(resolve => { entry.deliver = resolve }) : Promise.resolve(undefined)
        },
        signal: entry.abort.signal,
        current: () => current(entry),
        onDiscard(callback) { entry.onDiscard = callback },
        finish() { release(entry, 'finished') },
      }
    },
  }
}

export type ChannelPrefetch = ReturnType<typeof createChannelPrefetch>
