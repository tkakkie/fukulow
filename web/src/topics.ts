import { createActivityTarget, type Activity } from './activity'
import { createChannelAccess, type ChannelAccess } from './channel-access'
import * as api from './api'
import { createRequestDeadlines } from './request-deadlines'
import type { InitialRead, InitialTimeline } from './initial-timeline'
import { observeGeneration } from './observe-generation'
import { isBelowMutationFloor, observeReadAccess } from './projection-read-fences'
import type { DisplayIdentity, ListTimelineQuery, ListTopicsQuery, Message, MessagePage, Result, TimelinePage,
  StartupTimelineRequest, TopicHistoryQuery, TopicPage, TopicSummaryResponse } from './api'
import { coversTopicCounts, stampTopicEvidence, topicBaselineStarts } from './topic-summary-requests'
import { createTopicSummaries, type ProjectionActivityEntry, type SummaryRetry } from './topic-summaries'
import { completeCountFields } from './unread-counts'
import type { createSync } from './sync'
import { selectMainTimeline, selectTopicMessages, type TopicBaseline, type TopicLine } from './topic-selectors'
import { countSequencesAfter, rememberTopicMessages, trimMessages, topicEvidence, boundTopicEvidence } from './message-window'
import { INACTIVE_CHANNEL_LIMIT, MAIN_MESSAGE_LIMIT, TOPIC_MESSAGE_LIMIT, type ChannelState, type ReactionUpdates } from './protocol-types'
import { latestMessageCopy, knownMessageState } from './identity-order'
import { refreshMessageReactions } from './message-reactions'

type Sync = ReturnType<typeof createSync>
export type TopicsApi = {
  listTimeline(channel: string, query?: ListTimelineQuery, signal?: AbortSignal, request?: StartupTimelineRequest): Promise<Result<TimelinePage>>
  listTopics(channel: string, query?: ListTopicsQuery, signal?: AbortSignal): Promise<Result<TopicPage>>
  getTopicSummary(channel: string, topic: string, signal?: AbortSignal): Promise<Result<TopicSummaryResponse>>
  listTopicMessages(channel: string, topic: string, query?: TopicHistoryQuery, signal?: AbortSignal): Promise<Result<MessagePage>>
}
export const topicsApi = (organizationId: string, generation: () => string | undefined = () => undefined): TopicsApi => ({
  listTimeline: (c, q, signal, request) => api.listTimeline(organizationId, c, { history_generation: generation(), ...q }, undefined, signal, request),
  listTopics: (c, q, signal) => api.listTopics(organizationId, c, { history_generation: generation(), ...q }, undefined, signal),
  getTopicSummary: (c, t, signal) => api.getTopicSummary(organizationId, c, t, undefined, signal, { history_generation: generation() }),
  listTopicMessages: (c, t, q, signal) => api.listTopicMessages(organizationId, c, t, q, undefined, signal),
})
export type OlderPageOptions = {
  readonly shouldPublishError?: () => boolean
  readonly joinInFlight?: boolean
}
type Paging = { asOfSeq?: number; before?: number; through?: number; hasMore: boolean; hasNewer: boolean; following: boolean; newerCount: number; loading: boolean; error: boolean }
type TopicWindow = { asOfSeq?: number; messages: Map<number, Message>; before?: number; through?: number; initialized: boolean; hasMore: boolean; hasNewer: boolean; following: boolean; newerCount: number; loading: boolean; error: boolean; notFound: boolean; invalidationRetries: number; olderLoad?: Promise<void> }
const MAX_INITIAL_TOPIC_INVALIDATION_RETRIES = 3
const paging = (): Paging => ({ hasMore: true, hasNewer: false, following: true, newerCount: 0, loading: false, error: false })
const topicWindow = (): TopicWindow => ({ messages: new Map(), initialized: false, hasMore: true, hasNewer: false, following: true, newerCount: 0, loading: false, error: false, notFound: false, invalidationRetries: 0 })
const window = (channel: string, generation: number, accessGen: number) => ({ channel, generation, accessGen, revoked: false, main: paging(), list: paging(), messages: new Map<number, Message>(),
  mainOlderLoad: undefined as Promise<boolean> | undefined,
  listRead: Promise.resolve(), listVersion: 0, listPage: undefined as symbol | undefined,
  moveRefresh: undefined as { main: boolean; list: boolean; summaries: Set<string> } | undefined,
  activeTopic: undefined as string | undefined,
  mainTopics: new Set<string>(), listTopics: new Set<string>(), mainPositions: new Map<string, number>(), baselines: new Map<string, TopicBaseline>(), topics: new Map<string, TopicWindow>(),
  evidence: topicEvidence(), evidenceRefresh: new Set<string>(),
  summaryThrough: new Map<string, number>(),
  topicActivitySeq: new Map<string, number>(),
  topicLatestCreate: new Map<string, number>(),
  summaries: new Set<string>(), summaryDemands: new Map<string, number>(), summaryRetries: new Map<string, SummaryRetry>(), reads: new Map<ReadSlot, symbol>(), unavailable: false, awaitingConfirmation: false, staleSummaries: new Set<string>() })
type Window = ReturnType<typeof window>
type ProjectionPage = TimelinePage | TopicPage | TopicSummaryResponse | MessagePage
type ReadSlot = 'main' | 'list' | `summary:${string}` | `topic:${string}`

/** Session-owned projection windows around the existing unfiltered sync controller. No protocol state is copied. */
// Compose only via createTopicSync, or call replaceSession/close on topics before sync with a test.
export function createTopics(sync: Sync, options: {
  api: TopicsApi
  requestTimeoutMs?: number
  activity?: Activity
  initialTimeline?: InitialTimeline
  startupBootstrap?(): StartupTimelineRequest
  isDm?(channel: string): boolean
  isKnownOrdinary?(channel: string): boolean
  channelAccess?: ChannelAccess
  onTimelineAuthors?(identities: DisplayIdentity[]): void
  onInitialReadPosition?(channel: string, readSeq: number, asOfSeq: number): void
}) {
  const channelAccess = options.channelAccess ?? sync.channelAccess ?? createChannelAccess()
  let startupBootstrap = options.startupBootstrap
  const canonical = (channel: string, held: Message | undefined, incoming: Message) =>
    knownMessageState(sync.get().channels[channel], held, incoming)
  const windows = new Map<string, Window>()
  const purgedChannels = new Set<string>()
  const dmAwaitingConfirmation = new Set<string>()
  let mainLimit = MAIN_MESSAGE_LIMIT
  let topicLimit = TOPIC_MESSAGE_LIMIT
  // Access invalidation and teardown visit list and summary targets in registration order.
  const activityTargets = new Map<string, ProjectionActivityEntry>()
  const listeners = new Set<(channels: ReadonlySet<string>) => void>()
  const channelListeners = new Map<string, Set<() => void>>()
  const pendingChannels = new Set<string>()
  const deadlines = createRequestDeadlines()
  const snapshots = new Map<string, ReturnType<typeof snapshot>>()
  let closed = false
  let batching = false
  let sessionToken = 0
  let nextGeneration = 1
  const freezeWindow = (w: Window, preserveInitialTopicLoading = false) => {
    clearSummaryTimers(w)
    w.reads.clear()
    w.listVersion++
    w.listPage = undefined
    w.summaries.clear()
    w.main.loading = false
    w.mainOlderLoad = undefined
    w.list.loading = false
    for (const t of w.topics.values()) if (!preserveInitialTopicLoading || t.initialized) { t.loading = false; t.olderLoad = undefined }
  }
  const cancelReads = () => {
    for (const w of windows.values()) clearSummaryTimers(w)
    deadlines.cancel()
  }
  let previous = sync.get()
  const notify = (channel?: string | Iterable<string>) => {
    if (channel === undefined) {
      const all = new Set([...windows.keys(), ...snapshots.keys(), ...channelListeners.keys()])
      snapshots.clear()
      pendingChannels.clear()
      for (const ls of channelListeners.values()) ls.forEach(l => l())
      listeners.forEach(l => l(all))
      return
    }
    const ids = typeof channel === 'string' ? [channel] : channel
    for (const id of ids) {
      snapshots.delete(id)
      pendingChannels.add(id)
    }
    if (batching || pendingChannels.size === 0) return
    const changed = new Set(pendingChannels)
    pendingChannels.clear()
    for (const id of changed) channelListeners.get(id)?.forEach(l => l())
    listeners.forEach(l => l(changed))
  }
  function refetchMovedWindow(channel: string, stale: Window) {
    const prefix = `topic:${channel}:`
    const refresh = {
      main: stale.main.asOfSeq !== undefined || stale.main.loading || !!stale.moveRefresh?.main,
      list: stale.list.asOfSeq !== undefined || stale.list.loading || !!stale.moveRefresh?.list || activityTargets.has(`main:${channel}`),
      summaries: new Set([...(stale.moveRefresh?.summaries ?? []), ...stale.topics.keys(), ...stale.summaries, ...stale.summaryRetries.keys()]),
    }
    for (const [id] of stale.baselines) if (!stale.mainTopics.has(id) && !stale.listTopics.has(id)) refresh.summaries.add(id)
    for (const key of activityTargets.keys()) if (key.startsWith(prefix)) refresh.summaries.add(key.slice(prefix.length))
    const topic = stale.activeTopic
    if (topic !== undefined) refresh.summaries.add(topic)
    freezeWindow(stale)
    clearActivity(channel)
    const fresh = window(channel, nextGeneration++, channelAccess.generation(channel))
    fresh.moveRefresh = refresh
    fresh.activeTopic = topic
    if (topic !== undefined) fresh.topics.set(topic, topicWindow())
    windows.set(channel, fresh)
    queueMicrotask(() => {
      if (!current(channel, fresh)) return
      const pages = []
      if (refresh.main && fresh.main.asOfSeq === undefined) pages.push(loadMainPage(channel))
      if (refresh.list && fresh.list.asOfSeq === undefined) pages.push(controller.loadList(channel))
      if (topic !== undefined && fresh.activeTopic === topic && !fresh.topics.get(topic)?.initialized) void controller.loadTopic(channel, topic)
      if (topic !== undefined && refresh.summaries.has(topic)) void ensureSummary(channel, topic)
      // A first page can cover most held summaries in one request.
      void Promise.allSettled(pages).then(() => {
        if (!current(channel, fresh)) return
        fresh.moveRefresh = undefined
        for (const id of refresh.summaries) if (id !== topic) void ensureSummary(channel, id)
      })
    })
  }
  const dropWindow = (id: string, w: Window, purge = false) => {
    clearSummaryTimers(w)
    w.messages.clear(); w.baselines.clear(); w.mainTopics.clear(); w.listTopics.clear(); w.mainPositions.clear(); w.reads.clear(); w.staleSummaries.clear(); w.topicActivitySeq.clear(); w.topicLatestCreate.clear()
    for (const t of w.topics.values()) t.messages.clear()
    w.topics.clear(); w.activeTopic = undefined; w.moveRefresh = undefined
    clearActivity(id); windows.delete(id)
    if (purge) purgedChannels.add(id)
    snapshots.delete(id); pendingChannels.add(id)
  }
  const touchWindow = (id: string, w: Window) => {
    if (windows.get(id) !== w) return
    windows.delete(id); windows.set(id, w)
  }
  const canRetainInactive = (next: ReturnType<Sync['get']>, after: ChannelState | undefined, w: Window) =>
    next.running && next.organization === 'available' && next.connected &&
    after !== undefined && after.state !== 'unavailable' && !w.unavailable && !w.revoked && !channelAccess.isRevoked(w.channel) && !purgedChannels.has(w.channel) &&
    after.cursor !== null && !options.isDm?.(w.channel) && w.main.asOfSeq !== undefined && !w.main.hasNewer
  const evictInactiveLimit = (channels: ReturnType<Sync['get']>['channels']) => {
    const inactive: [string, Window][] = []
    for (const [id, w] of windows) if (!channels[id]?.watched) inactive.push([id, w])
    while (inactive.length > INACTIVE_CHANNEL_LIMIT) {
      const [id, w] = inactive.shift()!
      dropWindow(id, w)
    }
  }
  const mainPins = new Map<string, () => boolean>()
  const topicPins = new Map<string, { topic: string; pinned(): boolean }>()
  function applyPins(w: Window) {
    const main = mainPins.get(w.channel)
    if (main) w.main.following = main()
    const pin = topicPins.get(w.channel)
    const topic = pin && w.topics.get(pin.topic)
    if (topic) topic.following = pin.pinned()
  }
  const applyIncomingRecords = (id: string, w: Window, before: ChannelState | undefined, after: ChannelState, records?: ReadonlyMap<string, Message[]>) => {
    applyPins(w)
    const incoming = records?.get(id) ?? after.messages
    rememberTopicMessages(w.evidence, incoming)
    if (!w.main.following && w.messages.size + w.baselines.size >= mainLimit) w.main.hasNewer = true
    for (const m of incoming) {
      if (m.topic_id) {
        const seq = Math.max(m.created_seq, m.version)
        w.topicActivitySeq.set(m.topic_id, Math.max(w.topicActivitySeq.get(m.topic_id) ?? 0, seq))
        if (!m.deleted) {
          w.topicLatestCreate.set(m.topic_id, Math.max(w.topicLatestCreate.get(m.topic_id) ?? 0, m.created_seq))
        }
      }
      const held = w.messages.get(m.created_seq)
      const baseline = m.topic_id && w.baselines.get(m.topic_id)
      if (m.topic_id && m.version > m.created_seq &&
        (baseline || w.topics.has(m.topic_id) || held?.id === m.id || w.mainTopics.has(m.topic_id)) &&
        m.version > Math.max(w.evidence.mutations.get(m.topic_id) ?? 0, baseline ? baseline.asOfSeq : 0)) {
        const topic = m.topic_id
        w.evidence.mutations.set(topic, m.version)
        if (held?.id === m.id) w.mainTopics.add(topic)
        clearSummaryRetry(w, topic)
        if (!w.awaitingConfirmation) queueMicrotask(() => {
          if (!current(id, w) || !needsSummary(w, topic)) return
          const target = holdSummary(w, topic)
          if (target) target.invalidate('notice', 0)
          else void ensureSummaryForWindow(w, topic)
        })
      }
      if (w.awaitingConfirmation && m.topic_id && baseline && (m.created_seq > baseline.asOfSeq || m.version > baseline.asOfSeq)) {
        w.staleSummaries.add(m.topic_id)
      }
      if (baseline && baseline.summary.latest_message.id === m.id) {
        baseline.summary = { ...baseline.summary, latest_message: latestMessageCopy(baseline.summary.latest_message, m) }
      }
      const isCreation = !m.deleted && (m.version === m.created_seq ||
        (m.created_seq > (before?.cursor ?? Infinity) && after.messages.some(row => row.id === m.id)))
      const arrived = isCreation && m.created_seq > (before?.cursor ?? Infinity) && !before?.messages.some(old => old.created_seq === m.created_seq)
      if (arrived && w.main.hasNewer) w.main.newerCount++
      if (held?.id === m.id || (isCreation && m.created_seq > (w.main.asOfSeq ?? 0) && (!w.main.hasNewer || (m.topic_id && w.baselines.has(m.topic_id))))) {
        const state = canonical(id, held, m)
        if (state?.deleted) w.messages.delete(m.created_seq)
        else if (state) w.messages.set(m.created_seq, state)
      }
      for (const [topicId, t] of w.topics) {
        if (m.topic_id !== topicId) {
          const held = t.messages.get(m.created_seq)
          if (held?.id === m.id && held.version < m.version) t.messages.delete(m.created_seq)
          continue
        }
        if (!t.following && t.messages.size >= topicLimit) t.hasNewer = true
        if (arrived && t.hasNewer) t.newerCount++
        if (t.messages.has(m.created_seq) || (isCreation && !t.hasNewer)) {
          const state = canonical(id, t.messages.get(m.created_seq), m)
          if (state?.deleted) t.messages.delete(m.created_seq)
          else if (state) t.messages.set(m.created_seq, state)
        }
      }
    }
    trimMain(w, w.main.hasNewer ? 'older' : 'newer')
    for (const t of w.topics.values()) trimTopic(t, 'newer')
  }
  const reconcileSync = (syncChanged?: ReadonlySet<string>, records?: ReadonlyMap<string, Message[]>, reactionUpdates?: ReactionUpdates) => {
    const next = sync.get()
    if (next === previous) return false
    const globalChange = previous.running !== next.running ||
      previous.organization !== next.organization ||
      previous.historyEpoch !== next.historyEpoch ||
      previous.connected !== next.connected
    const candidates = globalChange
      ? new Set([...windows.keys(), ...snapshots.keys(), ...channelListeners.keys()])
      : syncChanged ? new Set([...syncChanged, ...Object.keys(reactionUpdates ?? {})]) : new Set(
          [...windows.keys(), ...snapshots.keys(), ...channelListeners.keys(), ...Object.keys(previous.channels), ...Object.keys(next.channels)].filter(
            id => previous.channels[id] !== next.channels[id],
          ),
        )
    for (const id of candidates) {
      const before = previous.channels[id], after = next.channels[id]
      const w = windows.get(id)
      const revoked = channelAccess.isRevoked(id)
      const isDm = Boolean(options.isDm?.(id))
      if (isDm) {
        if (before?.watched && !after?.watched) dmAwaitingConfirmation.add(id)
        else if (
          after?.watched && !revoked && after.state !== 'unavailable' &&
          next.running && next.organization === 'available' &&
          (after.subscription?.confirmed || (before?.latest !== undefined && after.latest === undefined && !after.historyError && after.cursor !== null))
        ) {
          dmAwaitingConfirmation.delete(id)
          purgedChannels.delete(id)
        }
      }
      if (w) {
        if (before && after && before.versionEpoch !== after.versionEpoch) {
          if (!after.watched || w.awaitingConfirmation) { dropWindow(id, w, true); continue }
          freezeWindow(w, true)
        }
        if (
          !after ||
          (!before?.watched && after.watched && (w.unavailable || w.revoked)) ||
          (!revoked && ((before?.cursor != null && after.cursor === null) || previous.historyEpoch !== next.historyEpoch))
        ) {
          dropWindow(id, w, previous.historyEpoch !== next.historyEpoch || w.awaitingConfirmation || w.revoked)
        } else if (before?.watched && !after.watched) {
          if (canRetainInactive(next, after, w)) {
            w.awaitingConfirmation = true
            freezeWindow(w)
            clearActivity(id)
            for (const t of w.topics.values()) t.messages.clear()
            w.topics.clear(); w.activeTopic = undefined; w.moveRefresh = undefined
            w.main.following = true; w.main.newerCount = 0
            touchWindow(id, w)
            evictInactiveLimit(next.channels)
          } else {
            dropWindow(id, w, !next.connected || next.organization !== 'available' || !next.running || after.state === 'unavailable' || w.unavailable || w.awaitingConfirmation || revoked || w.revoked)
          }
        } else if (!after.watched) {
          if (!canRetainInactive(next, after, w)) {
            dropWindow(id, w, !next.connected || next.organization !== 'available' || !next.running || after.state === 'unavailable' || w.unavailable || w.awaitingConfirmation || revoked || w.revoked)
          } else if (after.moveEpoch !== undefined && before?.moveEpoch !== after.moveEpoch) {
            dropWindow(id, w, true)
          } else if (before?.messages !== after.messages || records?.has(id)) {
            applyIncomingRecords(id, w, before, after, records)
          }
        } else if ((before?.state === 'unavailable' || w.unavailable) && after.state !== 'unavailable') {
          if (w.revoked || revoked) {
            dropWindow(id, w, true)
          } else {
            clearSummaryTimers(w)
            w.unavailable = false
            w.generation = nextGeneration++
            touchWindow(id, w)
          }
        } else if (!next.running || next.organization === 'unavailable' || after.state === 'unavailable' || revoked) {
          if (w.awaitingConfirmation) dropWindow(id, w, true)
          else { clearActivity(id); freezeWindow(w) }
        } else if (!next.connected && w.awaitingConfirmation) {
          dropWindow(id, w, true)
        } else if (after.moveEpoch !== undefined && before?.moveEpoch !== after.moveEpoch) {
          if (w.awaitingConfirmation) dropWindow(id, w, true)
          else refetchMovedWindow(id, w)
        } else {
          if (!before?.watched && after.watched) {
            touchWindow(id, w)
            if (w.main.asOfSeq === undefined) w.generation = nextGeneration++
          }
          if (before?.messages !== after.messages || records?.has(id)) {
            applyIncomingRecords(id, w, before, after, records)
          }
          const reactions = reactionUpdates?.[id]
          if (reactions) {
            for (const messages of [w.messages, ...Array.from(w.topics.values(), t => t.messages)]) {
              for (const [seq, message] of messages) {
                const updated = refreshMessageReactions(message, reactions)
                if (updated !== message) messages.set(seq, updated)
              }
            }
            for (const baseline of w.baselines.values()) {
              const latest_message = refreshMessageReactions(baseline.summary.latest_message, reactions)
              if (latest_message !== baseline.summary.latest_message) baseline.summary = { ...baseline.summary, latest_message }
            }
          }
          if (w.awaitingConfirmation && (after.subscription?.confirmed || (isDm && before?.latest !== undefined && after.latest === undefined && !after.historyError))) {
            w.awaitingConfirmation = false
            touchWindow(id, w)
            if (w.main.asOfSeq !== undefined) {
              holdMain(w)
              const heldTopics = [...w.baselines.keys()]
              const staleTopics: string[] = []
              for (const topicId of heldTopics) {
                holdSummary(w, topicId)
                const baseline = w.baselines.get(topicId)
                const known = w.evidence.sequences.get(topicId)?.at(-1)?.end ?? 0
                const activity = w.topicActivitySeq.get(topicId) ?? 0
                if (
                  w.staleSummaries.has(topicId) ||
                  needsSummary(w, topicId) ||
                  (baseline !== undefined && (known > baseline.asOfSeq || activity > baseline.asOfSeq))
                ) {
                  staleTopics.push(topicId)
                } else if (baseline !== undefined && after.cursor !== null && after.cursor > baseline.asOfSeq) {
                  const advanced: TopicBaseline = { asOfSeq: after.cursor, summary: baseline.summary }
                  topicBaselineStarts.set(advanced, topicBaselineStarts.get(baseline) ?? 0)
                  w.baselines.set(topicId, advanced)
                }
              }
              if (staleTopics.length > 0) {
                queueMicrotask(() => {
                  if (!current(id, w)) return
                  for (const topicId of staleTopics) {
                    w.staleSummaries.delete(topicId)
                    if (w.baselines.has(topicId)) void loadSummary(id, topicId)
                  }
                })
              } else {
                w.staleSummaries.clear()
              }
            } else {
              w.staleSummaries.clear()
            }
          }
        }
      }
      snapshots.delete(id)
      pendingChannels.add(id)
    }
    if (!next.running) cancelReads()
    previous = next
    return true
  }
  const withSync = <T>(channel: string, fn: () => T): T => {
    snapshots.delete(channel)
    pendingChannels.add(channel)
    batching = true
    try { return fn() } finally { batching = false }
  }
  const getWindow = (channel: string) => {
    let w = windows.get(channel)
    if (w && w.revoked && !channelAccess.isRevoked(channel)) {
      dropWindow(channel, w, true)
      w = undefined
    }
    if (!w) {
      windows.set(channel, w = window(channel, nextGeneration++, channelAccess.generation(channel)))
      if (!purgedChannels.has(channel)) rememberTopicMessages(w.evidence, sync.get().channels[channel]?.messages ?? [])
    }
    return w
  }
  const stopAccess = channelAccess.subscribe(change => {
    const w = windows.get(change.channelId)
    if (change.kind === 'revoke') {
      purgedChannels.add(change.channelId)
      if (!w) {
        clearActivity(change.channelId)
        notify(change.channelId)
        return
      }
      const watched = Boolean(sync.get().channels[change.channelId]?.watched)
      if (!watched || w.awaitingConfirmation) {
        dropWindow(change.channelId, w, true)
      } else {
        w.revoked = true
        clearActivity(change.channelId)
        freezeWindow(w)
        w.messages.clear(); w.baselines.clear(); w.mainTopics.clear(); w.listTopics.clear(); w.mainPositions.clear()
        w.summaryThrough.clear(); w.topicActivitySeq.clear(); w.topicLatestCreate.clear(); w.evidence = topicEvidence()
        w.main = paging(); w.list = paging(); w.moveRefresh = undefined
        const openTopicId = w.activeTopic
        const openTopic = openTopicId !== undefined ? w.topics.get(openTopicId) : undefined
        if (openTopic?.initialized) {
          for (const [topicId, t] of w.topics) {
            if (topicId !== openTopicId) { t.messages.clear(); w.topics.delete(topicId) }
          }
        } else {
          for (const t of w.topics.values()) t.messages.clear()
          w.topics.clear(); w.activeTopic = undefined
        }
      }
      notify(change.channelId)
    } else if ((change.kind === 'grant' || change.kind === 'clear') && change.wasRevoked) {
      if (w?.revoked) dropWindow(change.channelId, w, true)
      notify(change.channelId)
    }
  })
  const unsubscribe = sync.subscribe((changedChannels, records, _moves, reactionUpdates) => {
    reconcileSync(changedChannels, records, reactionUpdates)
    if (!batching) notify([])
  })
  const current = (channel: string, w: Window) => {
    if (!closed) reconcileSync()
    const s = sync.get()
    return !closed && s.running &&
      s.organization === 'available' && !channelAccess.isRevoked(channel) && windows.get(channel) === w && !w.unavailable &&
      s.channels[channel]?.watched === true && s.channels[channel]?.state !== 'unavailable'
  }

  const {
    clearSummaryRetry, clearSummaryTimers, needsSummary, summaryErrorFor, holdSummary, pruneActivity,
    ensureSummaryForWindow, loadSummary, ensureSummary, retrySummary, readTopicSummary, hasActivitySummary,
    subscribeSummary, clearSummaryListeners,
  } = createTopicSummaries(options, {
    activityTargets,
    getWindow,
    isHeldWindow: (channel, w) => windows.get(channel) === w,
    isRevoked: channel => channelAccess.isRevoked(channel),
    current,
    getChannel: channel => sync.get().channels[channel],
    readSummary: (channel, w, topic, run, withTimeout, signal) =>
      read(channel, w, `summary:${topic}`, run, false, withTimeout, signal),
    forgetSummaryRead: (w, topic) => { w.reads.delete(`summary:${topic}`) },
    markTopicNotFound(w, topic) {
      let t = w.topics.get(topic)
      if (!t) w.topics.set(topic, t = topicWindow())
      t.notFound = true
      t.messages.clear()
      w.baselines.delete(topic)
      w.mainTopics.delete(topic)
      w.listTopics.delete(topic)
      w.mainPositions.delete(topic)
      w.summaryThrough.delete(topic)
      w.staleSummaries.delete(topic)
      w.topicActivitySeq.delete(topic)
      w.topicLatestCreate.delete(topic)
      w.evidence.sequences.delete(topic)
      w.evidence.mutations.delete(topic)
      for (const [seq, m] of w.messages) if (m.topic_id === topic) w.messages.delete(seq)
      pruneActivity(w)
    },
    mergeBaselines,
    trimMain,
    settleSummaryHistory(channel, response) {
      withSync(channel, () => { void sync.settleHistory(channel, [response.topic.latest_message], response.observed_seq) })
    },
    notify,
    releaseActivity,
  })

  async function read<T extends ProjectionPage>(channel: string, w: Window, slot: ReadSlot, run: () => Promise<Result<T>>, bootstrap = false, withTimeout = true, signal?: AbortSignal, early?: InitialRead<T & Pick<TimelinePage, 'history_generation'>>) {
    const started = sync.get().channels[channel]
    const startedMutationSeq = started?.mutationSeq ?? 0
    const versionEpoch = started?.versionEpoch
    let accessGen = channelAccess.generation(channel)
    const token = Symbol(slot)
    w.reads.set(slot, token)
    const isCurrent = () => {
      if (!current(channel, w) || !channelAccess.isCurrent(channel, accessGen) || w.reads.get(slot) !== token) return false
      const active = sync.get().channels[channel]
      return active?.versionEpoch === versionEpoch && (!early || active?.latest === started?.latest)
    }
    let startedAt = 0
    const prefetched = early && await early.result
    let earlyFallback = false
    if (early && !isCurrent()) {
      const active = sync.get().channels[channel]
      if (bootstrap && early.signal.aborted && !channelAccess.isRevoked(channel) && !closed &&
        sync.get().running && sync.get().organization === 'available' &&
        windows.get(channel) === w && !w.unavailable && !w.reads.has(slot) && w.main.asOfSeq === undefined &&
        active?.watched && active.state !== 'unavailable' &&
        active.cursor === null && !active.subscription && active.latest === started?.latest && active.versionEpoch === versionEpoch) {
        // Non-revoked cold-start early Timeline was discarded (e.g. gain notice); issue one fresh bootstrap read.
        earlyFallback = true
        accessGen = channelAccess.generation(channel)
        w.accessGen = accessGen
        w.reads.set(slot, token)
      } else {
        return { result: { ok: false, kind: 'network' } as Result<T>, isCurrent, startedAt, endedByDeadline: false }
      }
    }
    const knownGeneration = sync.get().historyGeneration
    // An unversioned startup read cannot supersede a generation learned while it was in flight.
    const reuse = !earlyFallback && !early?.signal.aborted && prefetched &&
      (!prefetched.ok || knownGeneration === undefined || prefetched.data?.history_generation === knownGeneration)
    const session = sessionToken
    const networkFailure = { ok: false, kind: 'network' } as Result<T>
    const readNetwork = () => channelAccess.defer(channel, accessGen, () => {
      startedAt = stampTopicEvidence()
      return run()
    }, networkFailure, () => slot.startsWith('summary:') ? current(channel, w) : isCurrent())
    let reused = Boolean(reuse)
    const operation = reuse ? Promise.resolve(prefetched) : readNetwork()
    observeReadAccess(sync, operation, session, () => sessionToken)
    const deadline = withTimeout || signal ? deadlines.start<Result<T>>({ ok: false, kind: 'network' }, {
      timeoutMs: withTimeout ? options.requestTimeoutMs ?? 30_000 : undefined,
      signal,
    }) : undefined
    try {
      const deadlineToken = Symbol('deadline')
      const racedDeadline = deadline?.until.then(() => deadlineToken)
      let raced = reuse ? prefetched : await (racedDeadline ? Promise.race([operation, racedDeadline]) : operation)
      for (let attempt = 0; typeof raced !== 'symbol' && raced.ok && isCurrent(); attempt++) {
        const page = raced.data
        const messages = 'messages' in page ? page.messages
          : 'items' in page ? page.items.map(i => i.kind === 'message' ? i.message : i.topic.latest_message)
          : 'topics' in page ? page.topics.map(t => t.latest_message) : [page.topic?.latest_message]
        if (!messages.some(m => m?.my_reactions !== undefined)) break
        const check = sync.reactionBaselineStale(channel, page.observed_seq, !bootstrap)
        const stale = await (racedDeadline ? Promise.race([check, racedDeadline]) : check)
        if (typeof stale === 'symbol') {
          raced = deadlineToken
          break
        }
        if (!stale || !isCurrent()) break
        if (attempt === 1) {
          for (const message of messages) if (message) delete message.my_reactions
          break
        }
        reused = false
        const retry = readNetwork()
        observeReadAccess(sync, retry, session, () => sessionToken)
        raced = await (racedDeadline ? Promise.race([retry, racedDeadline]) : retry)
      }
      const endedByDeadline = typeof raced === 'symbol'
      const response: Result<T> = typeof raced === 'symbol' ? networkFailure : raced
      if (isCurrent() && observeGeneration(sync, response) === 'stale') {
        const result: Result<T> = response.ok ? { ok: false, kind: 'network' } : response
        return { result, isCurrent: () => false, startedAt, endedByDeadline }
      }
      const state = sync.get().channels[channel]
      const belowFloor = response.ok && response.data && typeof response.data === 'object' &&
        'as_of_seq' in response.data && typeof response.data.as_of_seq === 'number' &&
        isBelowMutationFloor(response.data.as_of_seq, startedMutationSeq, state)
      const result: Result<T> = belowFloor ? { ok: false, kind: 'http', status: 409, error: 'snapshot_expired' } : response.ok && !completeCountFields(response.data) ? { ok: false, kind: 'network' } : response
      // Bootstrap denials belong to sync's history request; C10 must never become a C9 denial.
      if (!bootstrap && !api.isOrganizationUnavailable(result) && isCurrent() &&
        api.isChannelDenial(result, { statuses: [403, 404], localNotFound: 'topic_not_found' })) {
        // C9: refuse sends and resubscription until explicit user selection.
        w.unavailable = true
        freezeWindow(w)
        withSync(channel, () => { void sync.channelUnavailable(channel) })
        notify(channel)
      }
      return { result, startedAt, endedByDeadline, isCurrent: reused ? () => !early?.signal.aborted && isCurrent() : isCurrent,
        initialReadSeq: reused ? early?.readSeq : undefined }
    } finally { deadline?.clear() }
  }
  function mergeBaselines(w: Window, response: Pick<TopicPage, 'as_of_seq' | 'topics'>, startedAt: number, fromList = false) {
    const { channel } = w
    if (windows.get(channel) !== w) return
    for (const summary of response.topics) {
      if (response.as_of_seq < (w.evidence.mutations.get(summary.id) ?? 0)) continue
      holdSummary(w, summary.id)
      const old = w.baselines.get(summary.id)
      const held = old?.summary.latest_message
      const state = canonical(channel, held?.id === summary.latest_message.id ? held : undefined, summary.latest_message)
      if (!state) continue
      if (fromList) w.listTopics.add(summary.id)
      const newer = !old || response.as_of_seq > old.asOfSeq || (response.as_of_seq === old.asOfSeq && summary.read_seq >= old.summary.read_seq)
      const latestMessage = held
        ? (held.deleted && !state.deleted && newer && response.as_of_seq >= held.version ? state : latestMessageCopy(held, state))
        : state
      const sameWatermark = old && response.as_of_seq === old.asOfSeq
      const equal = sameWatermark && summary.read_seq === old.summary.read_seq
      if (newer) {
        const baseline = { asOfSeq: response.as_of_seq, summary: {
          ...summary, latest_message: latestMessage, message_count: sameWatermark ? old.summary.message_count : summary.message_count,
          ...(equal ? { unread_count: Math.min(summary.unread_count, old.summary.unread_count),
            mention_unread_count: Math.min(summary.mention_unread_count, old.summary.mention_unread_count) } : {}),
        } }
        topicBaselineStarts.set(baseline, startedAt)
        w.baselines.set(summary.id, baseline)
        w.evidence.mutations.delete(summary.id)
      } else if (old) {
        old.summary = { ...old.summary, latest_message: latestMessage }
      }
    }
  }
  async function readList(channel: string, w: Window, run: () => Promise<Result<TopicPage>>, withTimeout = true, signal?: AbortSignal) {
    const version = w.listVersion, previous = w.listRead
    let release!: () => void
    w.listRead = new Promise<void>(resolve => { release = resolve })
    try {
      await previous
      if (!current(channel, w) || w.listVersion !== version) return { result: { ok: false, kind: 'network' } as Result<TopicPage>, isCurrent: () => false, startedAt: 0 }
      return await read(channel, w, 'list', run, false, withTimeout, signal)
    } finally { release() }
  }
  function holdMain(w: Window) {
    const { channel } = w
    if (windows.get(channel) !== w || !options.activity) return
    const key = `main:${channel}`
    const existing = activityTargets.get(key)
    if (existing) return existing.target
    const target = createActivityTarget<{ page: TopicPage; startedAt: number }>({
      load: async signal => {
        const epoch = sync.get().channels[channel]?.versionEpoch
        const { result, startedAt } = await readList(channel, w, () => options.api.listTopics(channel, undefined, signal), false, signal)
        if (sync.get().channels[channel]?.versionEpoch !== epoch) return { ok: false, kind: 'network' }
        return result.ok ? { ok: true, data: { page: result.data, startedAt } } : result
      },
      hide: () => { w.listVersion++; w.reads.delete('list') },
      accept: ({ page: response, startedAt }) => {
        if (!current(channel, w)) return
        mergeBaselines(w, response, startedAt, true)
        trimMain(w, w.main.hasNewer ? 'older' : 'newer')
        withSync(channel, () => { void sync.settleHistory(channel, response.topics.map(t => t.latest_message), response.observed_seq) })
        notify(channel)
      },
      error: r => {
        if (!api.isOrganizationUnavailable(r) && r.kind === 'http' &&
          (r.status === 403 || (r.status === 404 && r.error !== 'topic_not_found'))) void sync.channelUnavailable(channel)
      },
      terminal: r => !r.ok && r.kind === 'http' && (api.isSessionEnded(r) || r.status === 403 || r.status === 404),
      timeoutMs: options.requestTimeoutMs,
    })
    activityTargets.set(key, { close: target.close, release: options.activity.hold(key, target), target })
    return target
  }
  function releaseActivity(key: string) {
    const target = activityTargets.get(key)
    if (target) { target.close(); target.release(); activityTargets.delete(key) }
  }
  function clearActivity(channel?: string) {
    for (const key of activityTargets.keys()) if (channel === undefined || key.startsWith(`topic:${channel}:`) || key === `main:${channel}`) releaseActivity(key)
  }
  function trimTopic(t: TopicWindow, edge: 'older' | 'newer') {
    if (!trimMessages(t.messages, topicLimit, edge)) return
    if (edge === 'older') {
      t.hasNewer = true
      t.through = Math.max(...t.messages.keys())
    } else {
      t.hasMore = true
      t.before = Math.min(...t.messages.keys())
    }
  }
  function trimMain(w: Window, edge: 'older' | 'newer') {
    const lines = selectMainTimeline([], w.messages.values(), w.baselines.values(), w.evidence)
    const liveTopics = new Set([...w.messages.values()].flatMap(m => m.topic_id ? [m.topic_id] : []))
    const kept = [...lines]
    const cost = (line: typeof lines[number]) => line.kind === 'message' ? 1 :
      Number(w.baselines.has(line.topicId)) + Number(liveTopics.has(line.topicId))
    let size = kept.reduce((sum, l) => sum + cost(l), 0)
    const trimmed = size > mainLimit
    while (size > mainLimit) size -= cost(edge === 'older' ? kept.pop()! : kept.shift()!)
    const ids = new Set(kept.filter(l => l.kind === 'topic').map(l => l.topicId))
    const seqs = new Set(kept.filter(l => l.kind === 'message').map(l => l.message.created_seq))
    for (const [seq, m] of w.messages) if (m.topic_id ? !ids.has(m.topic_id) : !seqs.has(seq)) w.messages.delete(seq)
    for (const id of w.baselines.keys()) if (!ids.has(id)) {
      w.baselines.delete(id); w.mainTopics.delete(id); w.listTopics.delete(id); w.mainPositions.delete(id); w.summaryThrough.delete(id); w.topicActivitySeq.delete(id); w.topicLatestCreate.delete(id); w.evidence.mutations.delete(id)
      if (!w.topics.has(id)) { w.reads.delete(`summary:${id}`); w.summaries.delete(id); clearSummaryRetry(w, id) }
    }
    // Only the latest body of each Topic is needed; its count evidence has a separate lifetime.
    const latest = new Map<string, number>()
    for (const m of w.messages.values()) if (m.topic_id) latest.set(m.topic_id, Math.max(latest.get(m.topic_id) ?? 0, m.created_seq))
    for (const [seq, m] of w.messages) if (m.topic_id && seq !== latest.get(m.topic_id)) w.messages.delete(seq)
    if (trimmed) {
      // Auxiliary summaries do not prove that any main-page history was fetched.
      const covered = kept.filter(l => l.kind === 'message' || w.mainTopics.has(l.topicId) || liveTopics.has(l.topicId))
      const positions = covered.map(l => l.kind === 'message' ? l.message.created_seq : w.mainPositions.get(l.topicId) ?? l.position)
      if (positions.length) w.main.before = Math.min((w.main.asOfSeq ?? Infinity) + 1, ...positions)
      if (edge === 'older') {
        w.main.hasNewer = true
        w.main.through = positions.length ? Math.min(w.main.through ?? Infinity, Math.max(...positions)) : 0
      }
      else w.main.hasMore = true
    }
    boundTopicEvidence(w.evidence)
    for (const [id, baseline] of w.baselines) {
      if (!needsSummary(w, id)) clearSummaryRetry(w, id)
      else if (baseline.asOfSeq < w.evidence.floor && !w.summaries.has(id)) void ensureSummaryForWindow(w, id)
    }
    let total = [...windows.values()].reduce((n, value) => n + value.messages.size + value.baselines.size, 0)
    if (total > mainLimit) {
      const channels = sync.get().channels
      const others = [...windows.entries()].filter(([, other]) => other !== w)
      // Evict least-recently-used inactive windows before any watched window.
      others.sort(([idA], [idB]) => Number(Boolean(channels[idA]?.watched)) - Number(Boolean(channels[idB]?.watched)))
      for (const [id, other] of others) {
        if (total <= mainLimit) break
        total -= other.messages.size + other.baselines.size
        if (!channels[id]?.watched) {
          dropWindow(id, other)
        } else {
          other.messages.clear(); other.baselines.clear(); other.mainTopics.clear(); other.listTopics.clear(); other.mainPositions.clear()
          other.main = paging(); other.list = paging()
          other.summaryThrough.clear(); other.summaries.clear(); other.evidence = topicEvidence()
          for (const slot of other.reads.keys()) if (!slot.startsWith('topic:')) other.reads.delete(slot)
          clearActivity(id); clearSummaryTimers(other)
          snapshots.delete(id); pendingChannels.add(id)
        }
      }
    }
    pruneActivity(w)
  }
  function applyMain(w: Window, page: TimelinePage, startedAt: number, reactions: ReactionUpdates[string] = {}) {
    const { channel } = w
    if (windows.get(channel) !== w) return
    if (!w.awaitingConfirmation) purgedChannels.delete(channel)
    touchWindow(channel, w)
    applyPins(w)
    const older = w.main.asOfSeq !== undefined
    for (const item of page.items) {
      if (item.kind === 'message') {
        const message = refreshMessageReactions(item.message, reactions)
        const state = canonical(channel, w.messages.get(message.created_seq), message)
        if (state && !state.deleted) w.messages.set(message.created_seq, state)
      } else {
        w.mainTopics.add(item.topic.id)
        w.mainPositions.set(item.topic.id, item.topic.last_seq)
        const latest_message = refreshMessageReactions(item.topic.latest_message, reactions)
        const topic = latest_message === item.topic.latest_message ? item.topic : { ...item.topic, latest_message }
        mergeBaselines(w, { as_of_seq: page.as_of_seq, topics: [topic] }, startedAt)
      }
    }
    if (!w.awaitingConfirmation) holdMain(w)
    w.main.asOfSeq = page.as_of_seq
    w.main.through ??= page.as_of_seq
    w.main.before = page.items[0] && (page.items[0].kind === 'message' ? page.items[0].message.created_seq : page.items[0].topic.last_seq)
    w.main.hasMore = page.has_more
    trimMain(w, older ? 'older' : 'newer')
  }

  async function loadMainPage(channel: string, bootstrap = false, latest = false, restarted = false, place?: () => boolean, shouldPublishError?: () => boolean): Promise<Result<TimelinePage>> {
    if (!closed) reconcileSync()
    if (channelAccess.isRevoked(channel)) return { ok: false, kind: 'network' }
    if (bootstrap) {
      const w = getWindow(channel)
      w.main = paging(); w.messages.clear(); w.mainTopics.clear()
      if (!purgedChannels.has(channel)) {
        for (const m of sync.get().channels[channel]?.messages ?? []) { const state = canonical(channel, w.messages.get(m.created_seq), m); if (state && !state.deleted) w.messages.set(m.created_seq, state) }
      }
      trimMain(w, 'newer')
    }
    const w = getWindow(channel), p = w.main, generation = w.generation, accessGen = channelAccess.generation(channel)
    if (!current(channel, w) || (!latest && (p.loading || !p.hasMore))) return { ok: false, kind: 'network' }
    p.loading = true; p.error = false; notify(channel)
    const query: ListTimelineQuery = latest || p.asOfSeq === undefined ? { history_generation: sync.get().historyGeneration } : { history_generation: sync.get().historyGeneration, as_of_seq: p.asOfSeq, before_position: p.before }
    const early = bootstrap ? options.initialTimeline?.take(channel) : undefined
    const { result, isCurrent, startedAt, initialReadSeq } = await read(channel, w, 'main', () => {
      if (bootstrap && options.isDm?.(channel)) return Promise.resolve({ ok: false, kind: 'network' })
      const request = bootstrap && startupBootstrap?.()
      if (request) startupBootstrap = undefined
      const pageQuery = early ? { history_generation: sync.get().historyGeneration } : query
      return request ? options.api.listTimeline(channel, pageQuery, undefined, request) : options.api.listTimeline(channel, pageQuery)
    }, bootstrap, true, undefined, early)
    if (isCurrent() && !result.ok && result.kind === 'http' && result.error === 'snapshot_expired' && !restarted) {
      if (latest) {
        if (place?.() !== false) return loadMainPage(channel, bootstrap, latest, true, place)
      } else {
        for (const id of w.mainTopics) if (!w.listTopics.has(id) && !w.topics.has(id)) w.baselines.delete(id)
        w.main = paging(); w.messages.clear(); w.mainTopics.clear(); w.mainPositions.clear()
        return loadMainPage(channel, bootstrap, latest, true, place, shouldPublishError)
      }
    }
    // An empty log has no Message identities or Unread baselines to invalidate.
    // Its zero bootstrap cursor replays every Message, including post-snapshot arrivals.
    const accepted = () => isCurrent() || (bootstrap && channelAccess.isCurrent(channel, accessGen) && w.generation !== generation &&
      current(channel, w) && w.main === p && !w.reads.has('main') &&
      result.ok && result.data.as_of_seq === 0 && result.data.items.length === 0 && !result.data.has_more)
    if (accepted() && w.main === p) {
      p.loading = false; p.error = !result.ok && shouldPublishError?.() !== false
      if (result.ok) {
        const messages = result.data.items.map(item => item.kind === 'message' ? item.message : item.topic.latest_message)
        const reactions = withSync(channel, () => sync.settleProjection(channel, messages, result.data.observed_seq))
        if (!accepted() || w.main !== p || place?.() === false) {
          notify(channel)
          return { ok: false, kind: 'network' }
        }
        if (initialReadSeq !== undefined && isCurrent()) options.onInitialReadPosition?.(channel, initialReadSeq, result.data.as_of_seq)
        if (latest) {
          w.main = { ...paging(), following: p.following }
          w.messages.clear(); w.mainTopics.clear(); w.baselines.clear(); w.listTopics.clear(); w.mainPositions.clear(); w.list = paging()
          w.summaryThrough.clear(); pruneActivity(w)
        }
        // Seed before publishing rows so author watchers request only uncovered senders.
        const identities = result.data.authors.identities
        if (identities.length) options.onTimelineAuthors?.(identities)
        const wasPurged = purgedChannels.has(channel)
        applyMain(w, result.data, startedAt, reactions)
        if (query.as_of_seq === undefined) {
          const messages = sync.get().channels[channel]?.messages ?? []
          const cursor = sync.get().channels[channel]?.cursor ?? 0
          const suffix = messages.filter(m => m.created_seq > result.data.as_of_seq)
          rememberTopicMessages(w.evidence, wasPurged ? suffix : messages)
          const missing = cursor > result.data.as_of_seq && (sync.get().channels[channel]?.streamBase ?? Infinity) > result.data.as_of_seq
          if (missing) w.main.hasNewer = true
          else for (const m of suffix) { const state = canonical(channel, w.messages.get(m.created_seq), m); if (state && !state.deleted) w.messages.set(m.created_seq, state) }
          trimMain(w, 'newer')
        }
      }
      notify(channel)
    }
    return accepted() ? result : { ok: false, kind: 'network' }
  }
  async function reanchorMain(channel: string, w: Window, shouldPublishError?: () => boolean) {
    if (!current(channel, w)) return false
    const p = w.main
    p.loading = true; p.error = false; p.hasNewer = true; notify(channel)
    const { result, isCurrent } = await read(channel, w, 'main', () => options.api.listTimeline(channel, {}))
    if (!isCurrent() || w.main !== p) return false
    p.loading = false; p.error = !result.ok && shouldPublishError?.() !== false
    if (result.ok) {
      p.through = Math.min(result.data.as_of_seq, Math.max(p.through ?? p.asOfSeq ?? 0, sync.get().channels[channel]?.cursor ?? 0))
      p.asOfSeq = result.data.as_of_seq
      for (const id of w.mainTopics) {
        const ranges = w.evidence.sequences.get(id) ?? []
        const range = [...ranges].reverse().find(r => r.start <= p.asOfSeq!)
        if (range) w.mainPositions.set(id, Math.max(w.mainPositions.get(id) ?? 0, Math.min(range.end, p.asOfSeq)))
      }
      const lines = snapshot(channel).lines
      p.before = Math.min(...lines.map(l => l.kind === 'message' ? l.message.created_seq : w.mainPositions.get(l.topicId) ?? l.position))
      p.hasMore = true
      withSync(channel, () => { void sync.settleHistory(channel, result.data.items.map(i => i.kind === 'message' ? i.message : i.topic.latest_message), result.data.observed_seq) })
    }
    notify(channel)
    return result.ok
  }
  function snapshot(channel: string) {
    const w = closed ? window(channel, 0, 0) : getWindow(channel)
    const syncState = closed ? undefined : sync.get()
    const c = syncState?.channels[channel]
    const unavailable = w.unavailable || c?.state === 'unavailable' || syncState?.organization === 'unavailable'
    const revoked = !closed && channelAccess.isRevoked(channel)
    if (revoked) {
      const topicSnapshots = new Map<string, ReturnType<typeof topic>>()
      function topic(topicId: string) {
        const t = w.activeTopic === topicId ? w.topics.get(topicId) : undefined
        return { messages: t ? selectTopicMessages(topicId, [], t.messages.values()).slice(-TOPIC_MESSAGE_LIMIT) : [],
          before: undefined, through: t?.through,
          initialized: t?.initialized ?? false,
          loading: false, hasMore: false, hasNewer: false, newerCount: 0, error: false,
          notFound: t?.notFound ?? false, summaryError: null }
      }
      return { generation: w.generation, lines: [], topics: [],
        main: { ...paging(), hasMore: false, loading: false }, list: { ...paging(), hasMore: false, loading: false },
        unavailable, awaitingConfirmation: false,
        topic(topicId: string) {
          let value = topicSnapshots.get(topicId)
          if (!value) topicSnapshots.set(topicId, value = topic(topicId))
          return value
        } }
    }
    const awaiting = w.awaitingConfirmation || (Boolean(options.isDm?.(channel)) && dmAwaitingConfirmation.has(channel))
    if (awaiting && !(c?.watched && options.isKnownOrdinary?.(channel))) {
      const loading = Boolean(c?.watched && !unavailable && syncState?.running && syncState.connected)
      return {
        generation: w.generation,
        lines: [] as ReturnType<typeof selectMainTimeline>,
        topics: [] as Extract<ReturnType<typeof selectMainTimeline>[number], { kind: 'topic' }>[],
        main: { ...paging(), loading },
        list: { ...paging() },
        unavailable,
        awaitingConfirmation: true,
        topic(topicId: string) {
          return {
            messages: [] as Message[],
            before: undefined as number | undefined, through: undefined as number | undefined,
            initialized: false, loading: false, hasMore: true, hasNewer: false, newerCount: 0,
            error: false, notFound: false, summaryError: summaryErrorFor(w, topicId),
          }
        },
      }
    }
    const messages = w.main.asOfSeq === undefined && !purgedChannels.has(channel) ? (c?.messages ?? []) : []
    const merged = selectMainTimeline(messages, w.messages.values(), w.baselines.values(), w.evidence)
    for (const item of merged) {
      if (item.kind === 'topic') item.summaryError = summaryErrorFor(w, item.topicId)
    }
    // List/summary baselines supply counts, while main pages and sync records supply main membership.
    const visibleTopics = new Set([...w.mainTopics, ...[...w.messages.values(), ...messages].flatMap(m => m.topic_id ? [m.topic_id] : [])])
    const lines = merged.filter(l => l.kind === 'message' || (!l.latestMessage.deleted && visibleTopics.has(l.topicId)))
    const topicSnapshots = new Map<string, ReturnType<typeof topic>>()
    function topic(topicId: string) {
      const t = w.topics.get(topicId)
      return { messages: selectTopicMessages(topicId, t || purgedChannels.has(channel) ? [] : (c?.messages ?? []), t?.messages.values() ?? []).slice(-TOPIC_MESSAGE_LIMIT),
        before: t?.before, through: t?.through,
        initialized: t?.initialized ?? false,
        loading: t?.loading ?? false, hasMore: t?.hasMore ?? true, hasNewer: t?.hasNewer ?? false, newerCount: t?.newerCount ?? 0, error: t?.error ?? false,
        notFound: t?.notFound ?? false, summaryError: summaryErrorFor(w, topicId) }
    }
    return { generation: w.generation, lines, topics: merged.filter((l): l is TopicLine => l.kind === 'topic' && !l.latestMessage.deleted),
      main: { ...w.main }, list: { ...w.list },
      unavailable, awaitingConfirmation: false,
      topic(topicId: string) {
        let value = topicSnapshots.get(topicId)
        if (!value) topicSnapshots.set(topicId, value = topic(topicId))
        return value
      } }
  }
  function subscribe(listener: (channels: ReadonlySet<string>) => void, channel?: string): () => void {
    if (channel !== undefined) {
      const wrapped = () => listener(new Set([channel]))
      let set = channelListeners.get(channel)
      if (!set) channelListeners.set(channel, set = new Set())
      set.add(wrapped)
      return () => {
        set?.delete(wrapped)
        if (set?.size === 0) channelListeners.delete(channel)
      }
    }
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const controller = {
    reserveSearch(channel: string | undefined, scope: 'main' | 'topic', records: number) {
      const nextMain = MAIN_MESSAGE_LIMIT - (scope === 'main' ? records : 0)
      const nextTopic = TOPIC_MESSAGE_LIMIT - (scope === 'topic' ? records : 0)
      const trimMainNow = nextMain < mainLimit
      const trimTopicNow = nextTopic < topicLimit
      mainLimit = nextMain
      topicLimit = nextTopic
      if (trimMainNow) {
        const entry = channel !== undefined && windows.has(channel)
          ? [channel, windows.get(channel)!] as const : windows.entries().next().value
        if (entry) {
          const [id, w] = entry
          trimMain(w, w.main.hasNewer ? 'older' : 'newer')
          notify(id)
        }
      }
      if (trimTopicNow) for (const [id, w] of windows) {
        if (!w.topics.size) continue
        for (const t of w.topics.values()) trimTopic(t, t.hasNewer ? 'older' : 'newer')
        notify(id)
      }
    },
    countMessages(channel: string): Iterable<Message>[] {
      if (channelAccess.isRevoked(channel)) return []
      const w = windows.get(channel)
      const awaiting = Boolean(w?.awaitingConfirmation) || (Boolean(options.isDm?.(channel)) && dmAwaitingConfirmation.has(channel))
      return w && !awaiting ? [w.messages.values(), ...[...w.topics.values()].map(t => t.messages.values())] : []
    },
    subscribe,
    subscribeSummary,
    activityAccess(channel: string) {
      const w = windows.get(channel)
      if (!w) return
      if (!sync.get().channels[channel]?.watched) {
        dropWindow(channel, w, true)
        notify(channel)
        return
      }
      freezeWindow(w)
      w.generation = nextGeneration++; w.baselines.clear()
      for (const [key, entry] of activityTargets) if (key.startsWith(`topic:${channel}:`) || key === `main:${channel}`) entry.target.invalidate('access')
      notify(channel)
    },
    activityTopicRead(channel: string, topicId: string, readSeq?: number) {
      const w = windows.get(channel)
      if (!w || !w.awaitingConfirmation) return
      const baseline = w.baselines.get(topicId)
      if (!baseline) return
      if (readSeq === undefined || readSeq > baseline.summary.read_seq) w.staleSummaries.add(topicId)
    },
    isSummaryStale(channel: string, topicId: string) {
      const w = windows.get(channel)
      if (!w) return false
      const baseline = w.baselines.get(topicId)
      const known = w.evidence.sequences.get(topicId)?.at(-1)?.end ?? 0
      const activity = w.topicActivitySeq.get(topicId) ?? 0
      return w.staleSummaries.has(topicId) || needsSummary(w, topicId) || (baseline !== undefined && (known > baseline.asOfSeq || activity > baseline.asOfSeq))
    },
    refreshPending() {
      const pending: string[] = []
      for (const [id, w] of windows) if (w.awaitingConfirmation) pending.push(id)
      if (pending.length > 0) notify(pending)
    },
    hasActivitySummary,
    readTopicSummary,
    async activitySummary(channel: string, topic: string, minimumPosition = 0, minimumAsOfSeq?: number): Promise<Result<TopicSummaryResponse>> {
      const requirement = { asOfSeq: minimumAsOfSeq ?? sync.get().channels[channel]?.cursor ?? 0, readSeq: minimumPosition, after: 0 }
      const read = await controller.readTopicSummary(channel, topic, requirement)
      if (read && (!read.result.ok ||
        coversTopicCounts(requirement, read.result.data.as_of_seq, read.result.data.topic.read_seq, read.startedAt))) return read.result
      return { ok: false, kind: 'network' }
    },
    get(channel: string) {
      if (!closed) reconcileSync()
      let value = snapshots.get(channel)
      if (!value) snapshots.set(channel, value = snapshot(channel))
      return value
    },
    async loadMain(channel: string, loadOptions?: OlderPageOptions): Promise<boolean> {
      if (!closed) reconcileSync()
      if (channelAccess.isRevoked(channel)) return false
      if (sync.get().channels[channel]?.cursor === null) {
        await sync.getTimeline(channel).loadLatest()
        return sync.get().channels[channel]?.cursor !== null
      }
      const w = getWindow(channel), p = w.main
      if (w.awaitingConfirmation) {
        if (!current(channel, w)) return false
        dropWindow(channel, w, true)
        notify(channel)
        return (await loadMainPage(channel, false, false, false, undefined, loadOptions?.shouldPublishError)).ok
      }
      if (loadOptions?.joinInFlight && p.loading && w.mainOlderLoad) return w.mainOlderLoad
      const wasLoading = p.loading
      const run = (async () => {
        const first = snapshot(channel).lines[0]
        if (p.asOfSeq !== undefined && first && !p.loading &&
          (first.kind === 'message' ? first.message.created_seq : first.position) > p.asOfSeq &&
          !(await reanchorMain(channel, w, loadOptions?.shouldPublishError))) return false
        return (await loadMainPage(channel, false, false, false, undefined, loadOptions?.shouldPublishError)).ok
      })()
      if (!wasLoading && p.loading) {
        w.mainOlderLoad = run
        void run.finally(() => { if (w.mainOlderLoad === run) w.mainOlderLoad = undefined })
      }
      return run
    },
    async loadMainLatest(channel: string, place?: () => boolean) {
      const w = getWindow(channel)
      if (!current(channel, w) || place?.() === false) return
      options.initialTimeline?.discard(channel)
      return loadMainPage(channel, false, true, false, place)
    },
    releaseTopic(channel: string, topicId: string) {
      const w = windows.get(channel)
      if (!w) return
      if (w.activeTopic === topicId) { w.activeTopic = undefined; w.moveRefresh?.summaries.delete(topicId) }
      w.topics.get(topicId)?.messages.clear()
      if (!w.baselines.has(topicId)) clearSummaryRetry(w, topicId)
      w.reads.delete(`topic:${topicId}`); w.topics.delete(topicId); pruneActivity(w); notify(channel)
    },
    async loadTopicLatest(channel: string, topicId: string, place?: () => boolean) {
      const w = getWindow(channel)
      if (!current(channel, w) || place?.() === false) return
      return this.loadTopic(channel, topicId, true, true, place)
    },
    bindMainPin(channel: string, pinned: () => boolean) {
      mainPins.set(channel, pinned)
      return () => { if (mainPins.get(channel) === pinned) mainPins.delete(channel) }
    },
    bindTopicPin(channel: string, topic: string, pinned: () => boolean) {
      const binding = { topic, pinned }
      topicPins.set(channel, binding)
      return () => { if (topicPins.get(channel) === binding) topicPins.delete(channel) }
    },
    setMainPinned(channel: string, pinned: boolean) { const w = windows.get(channel); if (w) w.main.following = pinned },
    setTopicPinned(channel: string, topicId: string, pinned: boolean) {
      const t = windows.get(channel)?.topics.get(topicId); if (t) t.following = pinned
    },
    async bootstrap(channel: string): Promise<Result<MessagePage>> {
      const request = sync.get().channels[channel]?.latest
      let result: Result<TimelinePage>
      for (;;) {
        const w = getWindow(channel), generation = w.generation
        result = await loadMainPage(channel, true)
        if (sync.get().channels[channel]?.latest !== request) return { ok: false, kind: 'network' }
        // An invalidated nonempty snapshot still needs a fresh bootstrap.
        if (!result.ok && current(channel, w) && w.generation !== generation) continue
        break
      }
      if (!result.ok) return result
      // Bootstrap carries the trusted event watermark independently of visible Messages.
      if (sync.get().channels[channel]?.latest !== request) return { ok: false, kind: 'network' }
      const last = result.data.items.at(-1)
      const message = last?.kind === 'message' ? last.message : last?.topic.latest_message
      return { ok: true, data: {
        history_generation: result.data.history_generation,
        as_of_seq: result.data.as_of_seq,
        observed_seq: result.data.observed_seq,
        messages: message ? [message] : [],
        has_more: false,
      } }
    },
    async loadList(channel: string, restarted = false): Promise<void> {
      const w = getWindow(channel), p = w.list
      if (!current(channel, w) || p.loading || !p.hasMore) return
      const page = Symbol('list-page')
      w.listPage = page
      p.loading = true; p.error = false; notify(channel)
      const { result, isCurrent, startedAt } = await readList(channel, w, () => options.api.listTopics(channel,
        p.asOfSeq === undefined ? { history_generation: sync.get().historyGeneration } : { history_generation: sync.get().historyGeneration, as_of_seq: p.asOfSeq, before_position: p.before }))
      if (w.listPage !== page || w.list !== p) return
      w.listPage = undefined; p.loading = false
      if (!isCurrent()) { notify(channel); return }
      p.error = !result.ok
      if (!result.ok && result.kind === 'http' && result.error === 'snapshot_expired' && !restarted) {
        for (const id of w.listTopics) if (!w.mainTopics.has(id) && !w.topics.has(id)) w.baselines.delete(id)
        w.listTopics.clear(); w.list = paging()
        return this.loadList(channel, true)
      }
      if (result.ok) {
        mergeBaselines(w, result.data, startedAt, true)
        trimMain(w, 'older')
        p.asOfSeq = result.data.as_of_seq; p.before = result.data.topics[0]?.last_seq; p.hasMore = result.data.has_more
        withSync(channel, () => { void sync.settleHistory(channel, result.data.topics.map(t => t.latest_message), result.data.observed_seq) })
      }
      notify(channel)
    },
    loadSummary,
    ensureSummary,
    retrySummary,
    async loadTopic(channel: string, topicId: string, latest = false, restarted = false, place?: () => boolean, loadOptions?: OlderPageOptions): Promise<void> {
      const w = getWindow(channel)
      if (!current(channel, w)) return
      for (const [id, other] of windows) if (other !== w && other.topics.size) {
        for (const [topic, value] of other.topics) { value.messages.clear(); other.reads.delete(`topic:${topic}`) }
        other.topics.clear(); other.activeTopic = undefined; pruneActivity(other); notify(id)
      }
      if (w.activeTopic !== topicId) {
        const previousTopic = w.activeTopic
        w.activeTopic = topicId
        if (previousTopic !== undefined) controller.releaseTopic(channel, previousTopic)
      }
      let t = w.topics.get(topicId)
      if (!t) {
        for (const [id, old] of w.topics) { old.messages.clear(); w.reads.delete(`topic:${id}`); w.topics.delete(id) }
        pruneActivity(w)
        w.topics.set(topicId, t = topicWindow())
        applyPins(w)
        if (!purgedChannels.has(channel)) {
          for (const m of sync.get().channels[channel]?.messages ?? []) if (m.topic_id === topicId) { const state = canonical(channel, t.messages.get(m.created_seq), m); if (state && !state.deleted) t.messages.set(m.created_seq, state) }
        }
        trimMessages(t.messages, topicLimit)
      }
      if (!current(channel, w)) return
      if (!latest && t.loading) {
        if (loadOptions?.joinInFlight && t.olderLoad) return t.olderLoad
        return
      }
      if (!latest && !t.hasMore) return
      if (t.error) t.invalidationRetries = 0
      const older = t.initialized && !latest
      const run = (async () => {
        for (;;) {
          const initial = !t.initialized
          const startedVersionEpoch = sync.get().channels[channel]?.versionEpoch
          const startedAccessGen = channelAccess.generation(channel)
          t.loading = true; t.error = false; t.notFound = false; notify(channel)
          const { result, isCurrent, endedByDeadline } = await read(channel, w, `topic:${topicId}`, () => options.api.listTopicMessages(channel, topicId,
            latest || t.before === undefined ? { history_generation: sync.get().historyGeneration } : { history_generation: sync.get().historyGeneration, as_of_seq: t.asOfSeq, before_seq: t.before }))
          if (!isCurrent() || w.topics.get(topicId) !== t) {
            const invalidatedByVersionEpoch = initial && !t.initialized &&
              w.topics.get(topicId) === t && w.activeTopic === topicId &&
              current(channel, w) && channelAccess.isCurrent(channel, startedAccessGen) &&
              !w.reads.has(`topic:${topicId}`) &&
              sync.get().channels[channel]?.versionEpoch !== startedVersionEpoch
            if (invalidatedByVersionEpoch) {
              if (!endedByDeadline && t.invalidationRetries < MAX_INITIAL_TOPIC_INVALIDATION_RETRIES) {
                t.invalidationRetries++
                continue
              }
              t.loading = false
              t.error = loadOptions?.shouldPublishError?.() !== false
              notify(channel)
              return
            }
            if (w.topics.get(topicId) === t && !w.reads.has(`topic:${topicId}`) && t.loading) {
              t.loading = false
              notify(channel)
            }
            return
          }
          t.loading = false
          const reactions = result.ok
            ? withSync(channel, () => sync.settleProjection(channel, result.data.messages, result.data.observed_seq))
            : {}
          if (!isCurrent() || w.topics.get(topicId) !== t || place?.() === false) {
            notify(channel)
            return
          }
          if (!result.ok && result.kind === 'http' && result.error === 'snapshot_expired' && !restarted) {
            t.messages.clear(); t.asOfSeq = undefined; t.before = undefined; t.initialized = false; t.hasMore = true
            const state = sync.get().channels[channel]
            if (!purgedChannels.has(channel)) {
              for (const m of state?.messages ?? []) if (!m.deleted && m.topic_id === topicId && m.version >= state!.mutationSeq) t.messages.set(m.created_seq, m)
            }
            return controller.loadTopic(channel, topicId, true, true, place, loadOptions)
          }
          const missing = !result.ok && result.kind === 'http' && result.status === 404 && result.error === 'topic_not_found'
          t.notFound = missing
          t.error = !result.ok && !missing && loadOptions?.shouldPublishError?.() !== false
          if (result.ok) {
            t.invalidationRetries = 0
            t.asOfSeq = result.data.as_of_seq
            if (latest) t.messages.clear()
            if (!older) { t.hasNewer = false; t.following = true; t.newerCount = 0; t.through = undefined }
            t.initialized = true
            t.through = Math.max(t.through ?? 0, result.data.messages.at(-1)?.created_seq ?? 0)
            for (const incoming of result.data.messages) {
              const message = refreshMessageReactions(incoming, reactions)
              const state = canonical(channel, t.messages.get(message.created_seq), message)
              if (state && !state.deleted) t.messages.set(message.created_seq, state)
            }
            if (!older && !purgedChannels.has(channel)) {
              const suffix = (sync.get().channels[channel]?.messages ?? []).filter(m => !m.deleted && m.topic_id === topicId && m.created_seq > (t!.through ?? 0))
              if (w.evidence.floor > (t.through ?? 0) || countSequencesAfter(w.evidence.sequences.get(topicId) ?? [], t.through ?? 0) > suffix.length) t.hasNewer = true
              else for (const m of suffix) { const state = canonical(channel, t.messages.get(m.created_seq), m); if (state && !state.deleted) t.messages.set(m.created_seq, state) }
            }
            t.before = result.data.messages[0]?.created_seq; t.hasMore = result.data.has_more
            applyPins(w)
            trimTopic(t, older ? 'older' : 'newer')
            if (t.hasNewer) t.through = Math.max(0, ...t.messages.keys())
          }
          notify(channel)
          return
        }
      })()
      if (!latest) {
        t.olderLoad = run
        void run.finally(() => { if (t.olderLoad === run) t.olderLoad = undefined })
      }
      return run
    },
    replaceSession() { clearActivity(); sessionToken++; cancelReads(); windows.clear(); purgedChannels.clear(); dmAwaitingConfirmation.clear(); notify() },
    close() {
      closed = true; clearActivity(); stopAccess(); unsubscribe(); cancelReads(); windows.clear(); purgedChannels.clear(); dmAwaitingConfirmation.clear()
      notify(); listeners.clear(); channelListeners.clear(); clearSummaryListeners()
    },
  }
  return controller
}
export type Topics = ReturnType<typeof createTopics>
