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
  onExpire(callback: () => void): void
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
  onExpire?: () => void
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
  let backoffUntil = 0

  function release(entry: Slot, reason: 'finished' | 'discarded' | 'expired' = 'discarded') {
    if (slot !== entry) return
    slot = undefined
    clearTimeout(entry.timer)
    entry.completed = undefined
    entry.deliver?.()
    entry.deliver = undefined
    if (reason !== 'finished') {
      entry.abort.abort()
      prefetchEvidence()?.({ kind: 'invalidated' })
    }
    if (reason === 'expired') entry.onExpire?.()
    entry.onExpire = undefined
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
    prune() { if (slot && !current(slot)) release(slot, now() >= slot.expires ? 'expired' : 'discarded') },
    select(channel: string | null) {
      if (!slot) return
      if (slot.channel === channel && current(slot)) slot.selected = true
      else discard()
    },
    start(channel: string, generation: string, valid: Slot['valid']) {
      if (slot?.channel === channel || slot?.selected) return
      discard()
      if (gate.status() !== 'qualified' || speculativeTransportInFlight || now() < backoffUntil || !valid()) return
      const abort = new AbortController()
      const entry: Slot = {
        channel, abort, valid, expires: now() + INTENT_EXPIRY_MS,
        timer: setTimeout(() => release(entry, 'expired'), INTENT_EXPIRY_MS),
        selected: false, claimed: false,
      }
      slot = entry
      speculativeTransportInFlight = true
      void (async () => {
        let result: Result<TimelinePage>
        try { result = await load(channel, generation, abort.signal) }
        catch { result = { ok: false, kind: 'network' } }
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
        onExpire(callback) { entry.onExpire = callback },
        finish() { release(entry, 'finished') },
      }
    },
  }
}

export type ChannelPrefetch = ReturnType<typeof createChannelPrefetch>
