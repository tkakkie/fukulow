import { readHistoryGeneration, type Message, type MessagePage, type ReplyChainPage, type Result, type TimelinePage } from './api'
import type { InitialRead } from './initial-timeline'
import type { NavigationSnapshot } from './navigation'
import { createRequestDeadlines } from './request-deadlines'

type Pages = { channel: TimelinePage; topic: MessagePage; reply: ReplyChainPage }
type Kind = keyof Pages
export type IntentTrigger = 'pointer' | 'focus'
export type ReplyIntentAnchor = Pick<Message, 'id' | 'channel_id' | 'created_seq' | 'reply_root_id' | 'version' | 'deleted'>
export type IntentTarget =
  | { kind: 'channel'; channelId: string }
  | { kind: 'topic'; channelId: string; topicId: string }
  | { kind: 'reply'; anchor: ReplyIntentAnchor }

export type IntentRead<T> = InitialRead<T> & { release(): void }
type Entry = {
  kind: Kind
  channel: string
  id?: string
  abort: AbortController
  timer?: ReturnType<typeof setTimeout>
  focusTimer?: ReturnType<typeof setTimeout>
  result?: Promise<Result<Pages[Kind]> | undefined>
  selected: boolean
  claimed: boolean
}

const FOCUS_DELAY_MS = 120
const INTENT_LIFETIME_MS = 3_000
const REQUEST_LIFETIME_MS = 10_000

/** Holds one first page privately until the matching normal read claims it. */
export function createIntentPrefetch(reportAccess: (result: Result<unknown>) => void) {
  const deadlines = createRequestDeadlines()
  let active: Entry | undefined
  let inFlight = false
  let queued: (() => void) | undefined
  let backoffUntil = 0

  function release(entry: Entry) {
    if (active === entry) { active = undefined; queued = undefined }
    clearTimeout(entry.timer)
    clearTimeout(entry.focusTimer)
    entry.result = undefined
  }
  function cancel(entry: Entry) {
    release(entry)
    entry.abort.abort()
  }
  function discard(channel?: string) {
    if (active && (channel === undefined || active.channel === channel)) cancel(active)
  }
  function cancelUnclaimed(entry: Entry) {
    return () => {
      if (active === entry && !entry.selected && !entry.claimed) cancel(entry)
    }
  }
  function start<K extends Kind>(kind: K, channel: string, id: string | undefined, trigger: IntentTrigger, generation: string,
    load: (signal: AbortSignal) => Promise<Result<Pages[K]> | undefined>) {
    if (Date.now() < backoffUntil || active?.claimed || active?.selected) return
    if (active?.kind === kind && active.channel === channel && active.id === id && (active.result || trigger === 'focus')) {
      return cancelUnclaimed(active)
    }
    discard()
    const entry: Entry = { kind, channel, id, abort: new AbortController(), selected: false, claimed: false }
    active = entry
    const signal = entry.abort.signal
    const request = () => {
      if (active !== entry) return
      if (Date.now() < backoffUntil) { cancel(entry); return }
      if (inFlight) { queued = request; return }
      inFlight = true
      const operation = Promise.resolve().then(() => signal.aborted ? undefined : load(signal)).then(result => {
        if (!result) { if (!signal.aborted) release(entry); return }
        reportAccess(result)
        if (!result.ok) {
          const status = result.kind === 'http' ? result.status : result.serverStatus
          const retry = result.retryAfterMs ?? (status === 503 ? 1_000 : undefined)
          if (retry !== undefined) backoffUntil = Math.max(backoffUntil, Date.now() + retry)
          if (!signal.aborted) release(entry)
          if (entry.claimed && !signal.aborted && retry !== undefined) return result
          return
        }
        if (signal.aborted) return
        if (readHistoryGeneration(result.data)?.generation !== generation) { release(entry); return }
        return result
      }, () => { if (!signal.aborted) release(entry); return undefined })
      const settled = () => {
        inFlight = false
        const next = queued
        queued = undefined
        next?.()
      }
      void operation.then(settled, settled)
      entry.result = deadlines.wait(operation, undefined, { signal })
    }
    entry.timer = setTimeout(() => cancel(entry), INTENT_LIFETIME_MS)
    if (trigger === 'focus') entry.focusTimer = setTimeout(request, FOCUS_DELAY_MS)
    else request()
    return cancelUnclaimed(entry)
  }
  function select(kind: Kind, channel: string, id?: string) {
    if (!active) return
    if (active.kind !== kind || active.channel !== channel || active.id !== id || !active.result) discard()
    else active.selected = true
  }
  return {
    start,
    discard,
    get channel() { return active?.channel },
    navigate(organizationId: string, previous: NavigationSnapshot, next: NavigationSnapshot) {
      const target = next.target
      const old = previous.target
      if (next.searchResult || !target?.channelId || target.organizationId !== organizationId) discard()
      else if (target.topicId && (target.channelId !== old?.channelId || target.topicId !== old?.topicId)) {
        select('topic', target.channelId, target.topicId)
      } else if (target.panel?.startsWith('reply:') && target.panel !== old?.panel) {
        select('reply', target.channelId, target.panel.slice(6))
      } else if (target.channelId !== old?.channelId || target.topicId !== old?.topicId) select('channel', target.channelId)
      else if (target.panel !== old?.panel || target.organizationId !== old?.organizationId) discard()
    },
    take<K extends Kind>(kind: K, channel: string, id?: string): IntentRead<Pages[K]> | undefined {
      const entry = active
      if (!entry || entry.kind !== kind || entry.channel !== channel || entry.id !== id || entry.claimed) return
      if (!entry.result) { cancel(entry); return }
      entry.claimed = true
      clearTimeout(entry.timer)
      entry.timer = setTimeout(() => cancel(entry), REQUEST_LIFETIME_MS)
      // The kind checked above is the same discriminator used to store this page.
      return { result: entry.result as IntentRead<Pages[K]>['result'], signal: entry.abort.signal, release: () => release(entry) }
    },
  }
}

export type IntentPrefetch = ReturnType<typeof createIntentPrefetch>
