import type { ChannelPrefetch } from './channel-prefetch'
import type { Activity } from './activity'
import type { DisplayIdentity } from './api'
import type { InitialTimeline } from './initial-timeline'
import { createSync, timelineApi, type SyncOptions } from './sync'
import { createTopics, topicsApi, type TopicsApi } from './topics'

/** Opt-in composition for the Topic UI. Existing sync consumers keep their current history transport. */
export function createTopicSync(options: SyncOptions & {
  topicsApi?: TopicsApi
  activity?: Activity
  isDm?(channel: string): boolean
  isKnownOrdinary?(channel: string): boolean
  initialTimeline?: InitialTimeline
  prefetch?: ChannelPrefetch
  onTimelineAuthors?(identities: DisplayIdentity[]): void
  onInitialReadPosition?(channel: string, readSeq: number, asOfSeq: number): void
}) {
  const transport = options.api ?? timelineApi(options.organizationId ?? '')
  const projected = new Set<string>()
  const sync = createSync({ ...options, api: {
    ...transport,
    async listMessages(channel, query) {
      if (options.isDm?.(channel) || sync.get().channels[channel]?.cursor !== null ||
        query?.after_seq !== undefined || query?.before_seq !== undefined) return transport.listMessages(channel, query)
      if (options.isDm) projected.add(channel)
      const request = sync.get().channels[channel]?.latest
      const result = await topics.bootstrap(channel)
      // Discovery can finish while the initial projection is in flight.
      if (options.isDm?.(channel)) {
        projected.delete(channel)
        return sync.get().channels[channel]?.latest === request ? transport.listMessages(channel, query) : { ok: false, kind: 'network' }
      }
      return result
    },
  } })
  const topics = createTopics(sync, { api: options.topicsApi ?? topicsApi(options.organizationId ?? ''),
    requestTimeoutMs: options.requestTimeoutMs, activity: options.activity,
    initialTimeline: options.initialTimeline, prefetch: options.prefetch,
    isDm: options.isDm, isKnownOrdinary: options.isKnownOrdinary, channelAccess: options.channelAccess,
    onTimelineAuthors: options.onTimelineAuthors, onInitialReadPosition: options.onInitialReadPosition })
  function resolveDm(channel: string) {
    if (options.isDm?.(channel)) {
      options.initialTimeline?.discard(channel)
      options.prefetch?.discard(channel)
    }
    const c = sync.get().channels[channel]
    if (!c) { projected.delete(channel); return }
    if (!projected.has(channel) || !options.isDm?.(channel) || !c.watched ||
      c.cursor === null || c.latest !== undefined || c.state === 'unavailable') return
    // A Topic bootstrap retains only W. Reload the unfiltered window without moving its cursor.
    projected.delete(channel)
    void sync.getTimeline(channel).loadLatest()
  }
  let previous = sync.get()
  const stop = sync.subscribe(changed => {
    const state = sync.get()
    if (options.initialTimeline) {
      if (!state.running || state.organization === 'unavailable' || state.historyEpoch !== previous.historyEpoch ||
        (previous.connection !== null && state.connection !== previous.connection)) options.initialTimeline.discard()
      for (const channel of changed) {
        const old = previous.channels[channel], next = state.channels[channel]
        if (!next || !next.watched || next.state === 'unavailable' ||
          (old?.latest !== undefined && old.latest !== next.latest) ||
          (old && old.versionEpoch !== next.versionEpoch)) options.initialTimeline.discard(channel)
      }
    }
    options.prefetch?.prune()
    previous = state
    for (const channel of projected) resolveDm(channel)
  })
  function prefetchChannel(channel: string) {
    const state = sync.get(), before = state.channels[channel]
    const generation = state.historyGeneration
    if (!options.prefetch || !generation || before?.watched || before?.cursor != null ||
      topics.hasMainPage(channel) || options.isDm?.(channel) || sync.channelAccess.isBlocked(channel)) return
    const access = sync.channelAccess.generation(channel)
    return options.prefetch.start(channel, generation, result => {
      const current = sync.get(), next = current.channels[channel]
      const page = result?.ok ? result.data : undefined
      return current.running && current.session === 'signed_in' && current.organization === 'available' &&
        current.connected && current.connection === state.connection && current.historyEpoch === state.historyEpoch &&
        current.historyGeneration === generation && !options.accountSignal?.aborted &&
        sync.channelAccess.isCurrent(channel, access) && !sync.channelAccess.isBlocked(channel) &&
        !options.isDm?.(channel) && (next?.versionEpoch ?? 0) === (before?.versionEpoch ?? 0) &&
        (next?.mutationSeq ?? 0) === (before?.mutationSeq ?? 0) &&
        (!page || (page.history_generation === generation && (next?.cursor ?? 0) <= page.as_of_seq &&
          (next?.moveSeq ?? 0) <= page.as_of_seq))
    })
  }
  return { topics, resolveDm, prefetchChannel, sync: { ...sync,
    replaceSession(selfId: string) { options.initialTimeline?.discard(); options.prefetch?.discard(); projected.clear(); topics.replaceSession(); return sync.replaceSession(selfId) },
    async close() { options.initialTimeline?.discard(); options.prefetch?.discard(); stop(); projected.clear(); topics.close(); await sync.close() },
  } }
}
