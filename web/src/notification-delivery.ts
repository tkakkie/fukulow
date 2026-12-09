import { WasmNotificationPositions } from '../wasm/fukulow_client_core'
import { createActivityTarget } from './activity-target'
import * as api from './api'
import type { DesktopNotifications } from './desktop-notifications'
import { notificationEvent, validPosition, type NotificationEvent } from './notification-events'
import { createRequestDeadlines } from './request-deadlines'

const PAGE_SIZE = 50
type Baseline = api.UnreadChannel | api.Dm
type EventPage = { events: NotificationEvent[]; skipThrough?: number }
type Current = () => boolean

/** Notification delivery for one Organization selection. The floor is independent of Unread and sync. */
export function createNotificationDelivery(options: {
  account: DesktopNotifications
  organizationId: string
  selfId: string
  history(): string | undefined
  allowed(channel: string): boolean
  readPosition(channel: string, topic: string | null): number | undefined
  deleted(channel: string, message: string): boolean
  confirmSession(show: () => void): void
  readEvents(channel: string, query: api.ListChannelEventsQuery, signal: AbortSignal, current: Current): Promise<api.Result<api.ChannelEventPage>>
  readMessage(channel: string, query: api.ListMessagesQuery, signal: AbortSignal, current: Current): Promise<api.Result<api.MessagePage>>
  navigate(channel: string, topic: string | null): void
  timeoutMs?: number
  random?: () => number
}) {
  type Entry = ReturnType<typeof createEntry>
  const channels = new Map<string, Entry>()
  const accessFences = new Map<string, number>()
  let revision = 0
  let epoch = 0
  let closed = false
  const enabled = () => !closed && options.account.enabled()
  const capture = () => enabled() ? revision : undefined
  const stop = options.account.subscribe(reset)

  function reset() {
    epoch = ++revision
    for (const entry of channels.values()) entry.close()
    channels.clear()
    accessFences.clear()
  }

  function fence(channel: string) {
    if (!enabled()) return
    accessFences.set(channel, ++revision)
    channels.get(channel)?.close()
    channels.delete(channel)
  }

  function fresh(stamp: number | undefined, channel?: string): stamp is number {
    return enabled() && stamp !== undefined && stamp >= epoch &&
      (channel === undefined || stamp >= (accessFences.get(channel) ?? 0))
  }

  function createEntry(row: Baseline) {
    const id = row.id
    const positions = new WasmNotificationPositions(row.as_of_seq)
    const shown = new Set<() => void>()
    const clicks = new Set<AbortController>()
    const deadlines = createRequestDeadlines()
    let latest = row
    let active = true
    let lifetime = 0
    const current = () => active && enabled() && channels.get(id) === entry &&
      options.allowed(id) && options.history() === latest.history_generation
    const needed = () => latest.as_of_seq > positions.floor() &&
      (latest.kind === 'dm' || latest.mention_unread_count > 0)

    const target = createActivityTarget<EventPage | null>({
      random: options.random,
      timeoutMs: options.timeoutMs,
      async load(signal) {
        if (!current() || !needed()) return { ok: true, data: null }
        const history = latest.history_generation, watermark = latest.as_of_seq, after = positions.floor()
        const issued = lifetime
        const result = await options.readEvents(id, { after_seq: after, history_generation: history, limit: PAGE_SIZE },
          signal, () => current() && lifetime === issued && !signal.aborted)
        if (!result.ok) return result
        const page = result.data
        if (page.history_generation !== history || !Array.isArray(page.events) ||
          page.events.length > PAGE_SIZE || (page.has_more && page.events.length !== PAGE_SIZE)) return networkFailure
        const events: NotificationEvent[] = []
        for (const [offset, wire] of page.events.entries()) {
          const event = notificationEvent(wire)
          if (!event || event.channelId !== id || event.history !== history || event.seq !== after + offset + 1) return networkFailure
          events.push(event)
        }
        const last = events.at(-1)?.seq ?? after
        if (!page.has_more && last < watermark) return networkFailure
        return { ok: true, data: { events, skipThrough: page.has_more ? Math.max(watermark, last) : undefined } }
      },
      accept(page) {
        if (!current() || !page) return
        for (const event of page.events) decide(event)
        if (page.skipThrough !== undefined) positions.advance(page.skipThrough)
      },
    })

    async function open(message: Pick<api.Message, 'id' | 'created_seq' | 'history_generation'>) {
      if (!current()) return
      const issued = lifetime
      const request = new AbortController()
      const stillCurrent = () => current() && lifetime === issued && !request.signal.aborted
      clicks.add(request)
      try {
        const result = await deadlines.wait(options.readMessage(id, {
          after_seq: message.created_seq - 1, limit: 1, history_generation: message.history_generation,
        }, request.signal, stillCurrent), networkFailure, {
          timeoutMs: options.timeoutMs ?? 10_000,
          onTimeout: () => { request.abort(); return networkFailure },
        })
        if (!stillCurrent() || !result.ok || result.data.history_generation !== message.history_generation) return
        const found = result.data.messages.find(m => m.channel_id === id && m.id === message.id &&
          m.created_seq === message.created_seq && m.history_generation === message.history_generation)
        if (found) options.navigate(id, found.topic_id)
      } finally { clicks.delete(request) }
    }

    function unread(message: Pick<api.Message, 'id' | 'topic_id' | 'created_seq'>) {
      const held = options.readPosition(id, message.topic_id) ?? 0
      const read = message.topic_id === null ? Math.max(latest.read_seq, held) : held
      return message.created_seq > read && !options.deleted(id, message.id)
    }

    function decide(event: NotificationEvent) {
      if (!current() || event.history !== latest.history_generation) return
      const message = event.create
      if (!positions.observe(event.seq, message !== undefined) || !message) return
      if (message.deleted || message.sender === options.selfId ||
        (latest.kind !== 'dm' && !message.mentions?.some(mention => mention.member_id === options.selfId)) ||
        !unread(message) || document.visibilityState !== 'hidden') return
      const issued = lifetime
      // The platform callback retains only the route proof, never a Message body or identity.
      const proof = { id: message.id, created_seq: message.created_seq, history_generation: message.history_generation }
      const candidate = { ...proof, topic_id: message.topic_id }
      options.confirmSession(() => {
        if (!current() || lifetime !== issued || !unread(candidate)) return
        const close = options.account.show(latest.kind, { organizationId: options.organizationId, channelId: id, messageId: proof.id },
          proof.created_seq, () => { void open(proof) }, () => { if (close) shown.delete(close) })
        if (close) shown.add(close)
      })
    }

    const entry = {
      decide,
      listKind: () => latest.kind === 'dm' ? 'dm' : latest.archived ? 'archived' : 'channel',
      baseline(next: Baseline) {
        if (!active) {
          // N4: seed the floor from the returning list while retaining earlier decisions.
          positions.advance(next.as_of_seq)
          latest = next
          active = true
        } else if (next.as_of_seq >= latest.as_of_seq) latest = next
        if (current() && needed()) target.invalidate()
      },
      pause() {
        active = false
        lifetime++
        target.suspend()
        deadlines.cancel()
        for (const request of clicks) request.abort()
        clicks.clear()
        for (const close of shown) close()
      },
      close() {
        entry.pause()
        target.close()
        positions.free()
      },
    }
    return entry
  }

  function baseline(row: Baseline, stamp: number | undefined) {
    if (!fresh(stamp, row.id) || !options.allowed(row.id) || row.history_generation !== options.history() ||
      ![row.as_of_seq, row.read_seq, row.mention_unread_count].every(validPosition)) return
    let entry = channels.get(row.id)
    if (!entry) {
      entry = createEntry(row)
      channels.set(row.id, entry)
    }
    entry.baseline(row)
  }

  return {
    capture,
    baseline,
    ordinaryList(rows: api.UnreadChannel[], stamp: number | undefined, archived: boolean) {
      if (!fresh(stamp)) return
      const ids = new Set(rows.map(row => row.id))
      for (const [id, entry] of channels) {
        // K6: omission can be archive or restore. Suspend until a list authorizes delivery again.
        if (fresh(stamp, id) && entry.listKind() === (archived ? 'archived' : 'channel') && !ids.has(id)) entry.pause()
      }
      for (const row of rows) baseline(row, stamp)
    },
    retainDms(ids: ReadonlySet<string>) {
      for (const [id, entry] of channels) if (entry.listKind() === 'dm' && !ids.has(id)) fence(id)
    },
    event(event: NotificationEvent) { channels.get(event.channelId)?.decide(event) },
    fence,
    reset,
    close() { closed = true; stop(); reset() },
  }
}

const networkFailure = { ok: false, kind: 'network' } as const
