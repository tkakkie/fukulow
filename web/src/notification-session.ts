import * as api from './api'
import { createActivityTarget } from './activity-target'
import type { DesktopNotifications } from './desktop-notifications'
import { createNotificationDelivery } from './notification-delivery'
import { notificationEvent } from './notification-events'
import type { createSync, TimelineApi } from './sync'
import type { createUnread } from './unread'

export type SessionNotifications = {
  account: DesktopNotifications
  navigate(channel: string, topic: string | null): void
  readSession?(signal: AbortSignal): Promise<api.Result<api.AccountIdentity>>
}

/** Consume only list snapshots and socket frames accepted by their existing owners. */
export function connectNotifications(options: SessionNotifications & {
  organizationId: string
  selfId: string
  sync: ReturnType<typeof createSync>
  unread: Pick<ReturnType<typeof createUnread>, 'heldReadPosition'>
  timeline: TimelineApi
  refreshLists(): void
  reportAccess(result: api.Result<unknown>): void
  channelDenied(channel: string): void
  timeoutMs?: number
  random?: () => number
}) {
  const { account, sync, unread, timeline } = options
  const acceptsSession = account.captureSession()
  const access = sync.channelAccess
  const snapshots = new WeakMap<object, number>()
  const allowed = (channel: string) => sync.get().running && sync.get().organization === 'available' &&
    !access.isBlocked(channel)
  let pendingShows: { show(): void; prepare(): boolean }[] = []
  const readSession = options.readSession ?? (signal => api.getMe(undefined, signal))
  const sessionCheck = createActivityTarget<typeof pendingShows>({
    timeoutMs: options.timeoutMs,
    random: options.random,
    canLoad: () => account.enabled() && pendingShows.length > 0,
    async load(signal) {
      pendingShows = pendingShows.filter(entry => entry.prepare())
      const shows = pendingShows.slice()
      if (!shows.length) return { ok: true, data: shows }
      // Keep the checked callbacks on transient failure. Later arrivals need their own check.
      const result = await readSession(signal)
      if (api.isSessionEnded(result)) options.reportAccess(result)
      if (signal.aborted) return { ok: false, kind: 'network' }
      if (!acceptsSession(result)) return { ok: true, data: [] }
      return result.ok ? { ok: true, data: shows } : result
    },
    accept(shows) {
      pendingShows.splice(0, shows.length)
      for (const entry of shows) entry.show()
    },
  })

  async function read<T>(channel: string, current: () => boolean, request: () => Promise<api.Result<T>>): Promise<api.Result<T>> {
    const issue = sync.historyIssue()
    const result = await request().catch(() => ({ ok: false, kind: 'network' } as const))
    // C6 applies even if the originating Organization, read or permission epoch was retired.
    if (api.isSessionEnded(result)) { options.reportAccess(result); return result }
    if (!acceptsSession(result) || !current()) return { ok: false, kind: 'network' }
    options.reportAccess(result)
    if (!current()) return { ok: false, kind: 'network' }
    const observation = sync.observeHistoryResult(api.historyObservation(result), issue, 'current')
    if (!current() || observation === 'reset' || observation === 'stale') return { ok: false, kind: 'network' }
    if (!result.ok && api.isChannelDenial(result, { statuses: [403, 404] })) options.channelDenied(channel)
    return result
  }

  const delivery = createNotificationDelivery({
    ...options,
    history: () => sync.get().historyGeneration,
    allowed,
    readPosition: unread.heldReadPosition,
    deleted: sync.messageKnownDeleted,
    confirmSession(show, prepare) { pendingShows.push({ show, prepare }); sessionCheck.invalidate() },
    readEvents: (id, query, signal, current) => read(id, current, () => timeline.listChannelEvents(id, query, signal)),
    readMessage: (id, query, signal, current) => read(id, current, () => timeline.listMessages(id, query, signal)),
  })
  const refreshIfOn = () => { if (account.enabled()) options.refreshLists() }
  const stopSetting = account.subscribe(() => {
    pendingShows = []
    sessionCheck.suspend()
    refreshIfOn()
  })
  const stopAccess = access.subscribe(change => {
    if (change.kind === 'revoke') delivery.fence(change.channelId)
  })
  const stopSync = sync.onInput((input, result, previous) => {
    const state = sync.get()
    if (input.type === 'session_replaced' || state.session === 'sign_in_required') {
      account.reset()
      return
    }
    if (previous.historyEpoch !== state.historyEpoch || previous.organization !== state.organization || !state.running) {
      delivery.reset()
      return
    }
    if (!account.enabled()) return
    for (const id of result.changedChannels) {
      const before = previous.channels[id], after = state.channels[id]
      if (after?.state === 'unavailable' && before?.state !== 'unavailable') delivery.fence(id)
      if (after?.watched && after.state !== 'unavailable' && before?.state === 'unavailable') refreshIfOn()
    }
    if (input.type !== 'event' || input.connection !== state.connection) return
    if (input.event.type === 'subscribed') {
      const { channel_id: id, caught_up_seq } = input.event
      const before = previous.channels[id]?.subscription
      if (before?.id === input.subscription && before && caught_up_seq < before.after && state.channels[id]?.cursor === null) {
        delivery.fence(id)
        refreshIfOn()
      }
      return
    }
    const event = notificationEvent(input.event)
    if (event && previous.channels[event.channelId]?.subscription?.confirmed &&
      state.channels[event.channelId]?.subscription?.id === previous.channels[event.channelId]?.subscription?.id) {
      delivery.event(event)
    }
  })

  return {
    list<T extends object, Row extends object>(request: () => Promise<api.Result<T>>, rows: (data: T) => readonly Row[]) {
      const stamp = delivery.capture()
      const pending = request()
      if (stamp === undefined) return pending
      return pending.then(result => {
        if (acceptsSession(result) && result.ok) {
          snapshots.set(result.data, stamp)
          for (const row of rows(result.data)) snapshots.set(row, stamp)
        }
        return result
      })
    },
    ordinaryList(rows: api.Channel[], data: object, archived: boolean) {
      const stamp = snapshots.get(data)
      if (stamp !== undefined) delivery.ordinaryList(rows.filter((row): row is api.UnreadChannel => 'as_of_seq' in row), stamp, archived)
    },
    dmBaseline(row: api.Dm) { delivery.baseline(row, snapshots.get(row)) },
    retainDms: delivery.retainDms,
    fence: delivery.fence,
    start: refreshIfOn,
    close() {
      stopSetting(); stopAccess(); stopSync(); delivery.close()
      pendingShows = []
      sessionCheck.close()
    },
  }
}
