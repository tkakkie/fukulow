import * as api from './api'
import type { ChannelAccess } from './channel-access'
import { observeGeneration } from './observe-generation'
import { isBelowMutationFloor, observeReadAccess } from './projection-read-fences'
import type { Result, TimelinePage } from './api'
import type { ChannelState, SyncView } from './protocol-types'
import type { createRequestDeadlines } from './request-deadlines'
import type { createSync } from './sync'
import { stampTopicEvidence } from './topic-summary-requests'
import type { TopicsApi } from './topics'
import { completeCountFields } from './unread-counts'

type Sync = ReturnType<typeof createSync>
type Deadlines = ReturnType<typeof createRequestDeadlines>

type HeldRead = {
  channel: string
  windowGeneration: number
  connection: number
  subscriptionId: number
  accessGen: number
  historyEpoch: number
  versionEpoch: number
  startedMutationSeq: number
  startedAt: number
  session: number
  speculative: boolean
  status: 'loading' | 'held' | 'missed' | 'done'
  page?: TimelinePage
  done: Promise<boolean>
  resolveDone: (published: boolean) => void
  abort: AbortController
}

type ReturningProjectionDeps = {
  sync: Sync
  channelAccess: ChannelAccess
  api: Pick<TopicsApi, 'listTimeline'>
  deadlines: Deadlines
  requestTimeoutMs?: number
  isDm?: (channel: string) => boolean
  isKnownOrdinary?: (channel: string) => boolean
  getSessionToken: () => number
  isClosed: () => boolean
  canStartWindow: (channel: string) => boolean
  ensureWindowGeneration: (channel: string) => number
  isWindowCurrent: (channel: string, windowGen: number) => boolean
  setMainLoading: (channel: string, windowGen: number, loading: boolean, error?: boolean) => void
  publishPage: (channel: string, windowGen: number, page: TimelinePage, startedAt: number, fromSync: boolean) => void
  markUnavailable: (channel: string, windowGen: number) => void
  fallbackRead: (channel: string, windowGen: number) => void
}

/** Owns the overlapped first main projection read for a returning ordinary Channel until its matching subscription confirms access. */
export function createReturningProjection(deps: ReturningProjectionDeps) {
  const overlaps = new Map<string, HeldRead>()

  function isStillValid(held: HeldRead, requireConfirmed = false): boolean {
    if (deps.isClosed() || held.status === 'done' || overlaps.get(held.channel) !== held) return false
    if (held.session !== deps.getSessionToken()) return false
    const s = deps.sync.get()
    if (!s.running || s.organization !== 'available') return false
    if (s.connection !== held.connection) return false
    if (s.historyEpoch !== held.historyEpoch) return false
    if (!deps.channelAccess.isCurrent(held.channel, held.accessGen)) return false
    if (held.speculative && (deps.isDm?.(held.channel) || !deps.isKnownOrdinary?.(held.channel))) return false
    if (!deps.isWindowCurrent(held.channel, held.windowGeneration)) return false
    const c = s.channels[held.channel]
    if (!c || !c.watched || c.state === 'unavailable') return false
    if (c.versionEpoch !== held.versionEpoch) return false
    if (!c.subscription || c.subscription.id !== held.subscriptionId) return false
    if (requireConfirmed && !c.subscription.confirmed) return false
    return true
  }

  function finish(held: HeldRead, published: boolean, clearLoading = true) {
    if (overlaps.get(held.channel) === held) overlaps.delete(held.channel)
    if (held.status === 'done') return
    held.status = 'done'
    held.page = undefined
    held.abort.abort()
    if (clearLoading && !published) deps.setMainLoading(held.channel, held.windowGeneration, false)
    held.resolveDone(published)
  }

  function drop(channel?: string) {
    if (channel !== undefined) {
      const held = overlaps.get(channel)
      if (held) finish(held, false)
      return
    }
    for (const held of [...overlaps.values()]) finish(held, false)
  }

  function tryPublish(held: HeldRead, fromSync: boolean): boolean {
    if (held.status !== 'held' || !held.page || !isStillValid(held, true)) return false
    const page = held.page
    const state = deps.sync.get()
    const c = state.channels[held.channel]
    if (state.historyGeneration !== undefined && page.history_generation !== state.historyGeneration) {
      finish(held, false)
      return false
    }
    if (isBelowMutationFloor(page.as_of_seq, held.startedMutationSeq, c)) {
      const windowGen = held.windowGeneration
      finish(held, false)
      queueMicrotask(() => deps.fallbackRead(held.channel, windowGen))
      return false
    }
    const { channel, windowGeneration, startedAt } = held
    finish(held, true, false)
    deps.publishPage(channel, windowGeneration, page, startedAt, fromSync)
    return true
  }

  function createGate(
    channel: string,
    state: SyncView,
    channelState: ChannelState,
    speculative: boolean,
    status: 'loading' | 'missed',
  ): HeldRead | undefined {
    if (state.connection === null || !channelState.subscription || channelState.subscription.confirmed) return undefined
    const windowGeneration = deps.ensureWindowGeneration(channel)
    const accessGen = deps.channelAccess.generation(channel)
    const session = deps.getSessionToken()
    let resolveDone!: (published: boolean) => void
    const done = new Promise<boolean>(resolve => { resolveDone = resolve })
    const held: HeldRead = {
      channel,
      windowGeneration,
      connection: state.connection,
      subscriptionId: channelState.subscription.id,
      accessGen,
      historyEpoch: state.historyEpoch,
      versionEpoch: channelState.versionEpoch,
      startedMutationSeq: channelState.mutationSeq,
      startedAt: 0,
      session,
      speculative,
      status,
      done,
      resolveDone,
      abort: new AbortController(),
    }
    overlaps.set(channel, held)
    deps.setMainLoading(channel, windowGeneration, true, false)
    return held
  }

  function deferUntilConfirmed(channel: string, state: SyncView, channelState: ChannelState) {
    if (
      deps.isClosed() ||
      !state.running ||
      state.organization !== 'available' ||
      deps.channelAccess.isRevoked(channel) ||
      deps.channelAccess.isUnavailable(channel) ||
      !channelState.watched ||
      channelState.state === 'unavailable' ||
      !deps.canStartWindow(channel)
    ) {
      return
    }
    const existing = overlaps.get(channel)
    if (existing) finish(existing, false)
    createGate(channel, state, channelState, false, 'missed')
  }

  function start(channel: string, state: SyncView, channelState: ChannelState) {
    const held = createGate(channel, state, channelState, true, 'loading')
    if (!held) return
    const { accessGen, session } = held

    const networkFailure: Result<TimelinePage> = { ok: false, kind: 'network' }
    const operation = deps.channelAccess.defer(
      channel,
      accessGen,
      () => {
        held.startedAt = stampTopicEvidence()
        return deps.api.listTimeline(channel, { history_generation: deps.sync.get().historyGeneration })
      },
      networkFailure,
      () => isStillValid(held),
    )
    observeReadAccess(deps.sync, operation, session, deps.getSessionToken)
    const deadline = deps.deadlines.start<Result<TimelinePage>>(networkFailure, {
      timeoutMs: deps.requestTimeoutMs ?? 30_000,
      signal: held.abort.signal,
    })

    void Promise.race([operation, deadline.until]).then(response => {
      deadline.clear()
      if (held.status !== 'loading') return
      if (!isStillValid(held)) {
        finish(held, false)
        return
      }
      if (observeGeneration(deps.sync, response) === 'stale') {
        finish(held, false)
        return
      }
      if (!isStillValid(held)) {
        finish(held, false)
        return
      }
      if (!api.isOrganizationUnavailable(response) &&
        api.isChannelDenial(response, { statuses: [403, 404], localNotFound: 'topic_not_found' })) {
        const windowGen = held.windowGeneration
        finish(held, false)
        deps.markUnavailable(channel, windowGen)
        return
      }
      if (api.isOrganizationUnavailable(response) || api.isSessionEnded(response)) {
        finish(held, false)
        return
      }
      const currentChannel = deps.sync.get().channels[channel]
      const belowFloor = response.ok && isBelowMutationFloor(response.data.as_of_seq, held.startedMutationSeq, currentChannel)
      if (response.ok && !belowFloor && completeCountFields(response.data)) {
        held.page = response.data
        held.status = 'held'
        if (isStillValid(held, true)) tryPublish(held, false)
        return
      }
      if (isStillValid(held, true)) {
        const windowGen = held.windowGeneration
        finish(held, false)
        deps.fallbackRead(channel, windowGen)
        return
      }
      // Wait for subscription confirmation before falling back to the normal read.
      held.status = 'missed'
    })
  }

  return {
    awaitActive(channel: string): Promise<boolean> | undefined {
      return overlaps.get(channel)?.done
    },
    deferUntilConfirmed,
    drop,
    onSyncTransition(
      channel: string,
      before: ChannelState | undefined,
      after: ChannelState | undefined,
      state: SyncView,
      hasTombstone = false,
    ) {
      const existing = overlaps.get(channel)
      if (existing) {
        if (!isStillValid(existing)) {
          finish(existing, false)
        } else if (hasTombstone) {
          if (after?.subscription?.id === existing.subscriptionId && after.subscription.confirmed) {
            const windowGen = existing.windowGeneration
            finish(existing, false)
            queueMicrotask(() => deps.fallbackRead(channel, windowGen))
          } else {
            existing.page = undefined
            existing.status = 'missed'
            existing.abort.abort()
          }
          return
        } else if (
          after &&
          after.mutationSeq !== before?.mutationSeq &&
          existing.status === 'held' &&
          existing.page &&
          isBelowMutationFloor(existing.page.as_of_seq, existing.startedMutationSeq, after)
        ) {
          existing.page = undefined
          existing.status = 'missed'
          if (after?.subscription?.id === existing.subscriptionId && after.subscription.confirmed) {
            const windowGen = existing.windowGeneration
            finish(existing, false)
            queueMicrotask(() => deps.fallbackRead(channel, windowGen))
          }
          return
        } else if (after?.subscription?.id === existing.subscriptionId && after.subscription.confirmed) {
          if (existing.status === 'held') {
            tryPublish(existing, true)
          } else if (existing.status === 'missed') {
            const windowGen = existing.windowGeneration
            finish(existing, false)
            queueMicrotask(() => deps.fallbackRead(channel, windowGen))
          }
          return
        } else {
          return
        }
      }

      if (
        deps.isClosed() ||
        !state.running ||
        state.organization !== 'available' ||
        state.connection === null ||
        deps.channelAccess.isRevoked(channel) ||
        deps.channelAccess.isUnavailable(channel) ||
        before?.watched === true ||
        before?.state === 'unavailable' ||
        after?.watched !== true ||
        after.state === 'unavailable' ||
        after.cursor === null ||
        !after.subscription ||
        after.subscription.confirmed ||
        deps.isDm?.(channel) ||
        !deps.isKnownOrdinary?.(channel) ||
        !deps.canStartWindow(channel)
      ) {
        return
      }
      start(channel, state, after)
    },
  }
}
