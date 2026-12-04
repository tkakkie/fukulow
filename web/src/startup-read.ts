import { supersededRead } from './activity-target'
import { isOrganizationUnavailable, isSessionEnded, type ChannelList, type getInitialTimeline, type getStartupChannels, type InitialTimelineResponse, type listTimeline, type Result, type TimelinePage } from './api'
import { markChannelsRead, markPerformance, STARTUP_MARKS } from './channels'
import { startInitialTimeline, type InitialTimeline } from './initial-timeline'
import type { Navigation } from './navigation'
import type { NavigationTarget } from './navigation-url'
import { createRequestDeadlines } from './request-deadlines'
import { completeCountFields } from './unread-counts'

const networkFailure = { ok: false, kind: 'network' } as const
const SOCKET_GRACE_MS = 1_000

export type StartupChannels = Promise<Result<ChannelList> | typeof supersededRead>

export function startInitialSelection(options: {
  organizationId: string
  route(): NavigationTarget | null
  navigation?: Pick<Navigation, 'subscribe'>
  accountSignal: AbortSignal
  membershipConfirmed: Promise<boolean>
  loadStartup?: typeof getStartupChannels
  loadInitialTimeline?: typeof getInitialTimeline
  loadChannels?(id: string, signal: AbortSignal, fallback?: boolean): Promise<Result<ChannelList>>
  loadTimeline?: typeof listTimeline
  onEnded(): void
  onUnavailableBeforeSession(): void
}) {
  const { organizationId, accountSignal, loadStartup, loadInitialTimeline, loadChannels, loadTimeline } = options
  const initialChannelHint = () => {
    const target = options.route()
    return target?.organizationId === organizationId ? target.channelId : null
  }
  const hint = initialChannelHint()
  const selection = new AbortController()
  const timelineSelection = new AbortController()
  const alive = AbortSignal.any([accountSignal, selection.signal])
  const timelineAlive = AbortSignal.any([alive, timelineSelection.signal])
  const deadlines = createRequestDeadlines()
  let unavailable = false
  let onUnavailable = options.onUnavailableBeforeSession
  let initialTimeline: InitialTimeline | undefined
  const unsubscribe = options.navigation?.subscribe(() => {
    const next = initialChannelHint()
    if (next !== hint) timelineSelection.abort()
    initialTimeline?.select(next)
  })

  function report<T>(result: Result<T>, timeline = false) {
    // As in C6, selection and deadline fences do not retire the Account Session.
    if (accountSignal.aborted) return result
    if (isSessionEnded(result)) options.onEnded()
    else if (!alive.aborted && (isOrganizationUnavailable(result) ||
      (timeline && !timelineAlive.aborted && !result.ok && result.kind === 'http' && result.status === 403))) {
      unavailable = true
      onUnavailable()
    }
    return result
  }

  function bounded<T>(load: (signal: AbortSignal) => Promise<Result<T>>, lifetime: AbortSignal, timeline = false) {
    const transport = new AbortController()
    const signal = AbortSignal.any([accountSignal, transport.signal])
    const request = Promise.resolve().then(() => load(signal)).then(result => report(result, timeline)).catch(() => networkFailure)
    const result = deadlines.wait(request, networkFailure as Result<T>, {
      signal, timeoutMs: 10_000,
      onTimeout() { transport.abort(); return networkFailure },
    })
    // A retired selection stops waiting, while the transport remains bounded and can report C6.
    return { result: deadlines.wait(result, networkFailure, { signal: lifetime }), abort: () => transport.abort() }
  }

  const listReplacement = new AbortController()
  let listReadId: string | undefined
  const list = loadStartup && bounded(signal => {
    listReadId = markChannelsRead(['initial', 'startup-list'])
    return loadStartup(organizationId, undefined, signal, listReadId)
  }, AbortSignal.any([alive, listReplacement.signal]))
  let listSettled = !list
  let listGeneration: string | undefined
  const listResult = list?.result.then(result => {
    listSettled = true
    if (listReplacement.signal.aborted) return supersededRead
    if (!result.ok) return result
    const data = result.data?.channel_list
    if (!Array.isArray(data?.channels) || !completeCountFields(data)) return networkFailure
    listGeneration = data.history_generation
    return { ok: true, data } as const
  })
  const initialChannels: StartupChannels | undefined = (listResult || loadChannels) ? options.membershipConfirmed.then(async confirmed => {
    if (!confirmed || alive.aborted) return networkFailure
    const result = await listResult
    if (alive.aborted) return networkFailure
    if (result === supersededRead || result?.ok || (result && (isSessionEnded(result) || isOrganizationUnavailable(result)))) return result
    if (!loadChannels) return networkFailure
    const fallback = list ? loadChannels(organizationId, accountSignal, true) : loadChannels(organizationId, accountSignal)
    return fallback.then(result => report(result)).catch(() => networkFailure)
  }) : undefined

  const readTimeline = (history_generation?: string) => loadInitialTimeline && bounded(async signal => {
    const result = await loadInitialTimeline(organizationId, { channel_id: hint ?? undefined, history_generation }, undefined, signal)
    if (!result.ok) return result
    const timeline = result.data?.timeline
    if (timeline === null || (timeline?.channel && (!hint || timeline.channel_id === hint) &&
      Array.isArray(timeline.page?.items) && Array.isArray(timeline.authors?.identities) &&
      Number.isSafeInteger(timeline.read_seq) && timeline.read_seq >= 0)) return result
    return networkFailure
  }, timelineAlive, true).result
  const firstTimeline = readTimeline()

  function startSocketGate() {
    if (!listResult || listSettled) return
    return deadlines.wait(listResult.then(() => {}), undefined, {
      signal: alive, timeoutMs: SOCKET_GRACE_MS,
      onTimeout() {
        if (listSettled) return
        markPerformance(STARTUP_MARKS.listSuperseded, { id: listReadId, reasons: ['superseded'] })
        listReplacement.abort()
        list?.abort()
      },
    })
  }

  function rereadTimeline(result: Result<InitialTimelineResponse> | undefined) {
    if (timelineAlive.aborted) return
    if (result?.ok && result.data.timeline && listGeneration !== undefined &&
      result.data.timeline.page.history_generation !== listGeneration) {
      markPerformance(STARTUP_MARKS.timelineReread, { reasons: ['generation-mismatch'] })
      return readTimeline(listGeneration)
    }
  }

  function stage(result: Result<InitialTimelineResponse> | undefined) {
    if (timelineAlive.aborted) result = undefined
    const timeline = result?.ok ? result.data.timeline ?? undefined : undefined
    const selectedId = initialChannelHint() ?? timeline?.channel_id ?? null
    const historyConflict = result?.ok === false && result.kind === 'http' &&
      result.status === 409 && result.error === 'history_generation_changed'
    let prefetched: Result<TimelinePage> | undefined
    if (timeline && timeline.channel_id === selectedId) {
      prefetched = { ok: true, data: { ...timeline.page, authors: timeline.authors } }
    } else if (result && !result.ok && result.kind === 'http' && result.status === 404 && result.error === 'channel not found') {
      // Preserve the scoped denial for the selected Channel's C9 transition.
      prefetched = result
    }
    if (loadTimeline && loadInitialTimeline && selectedId && !historyConflict) {
      initialTimeline = startInitialTimeline({
        organizationId, accountSignal, channelHint: selectedId, prefetched, load: loadTimeline,
        readSeq: timeline?.channel_id === selectedId ? timeline.read_seq : undefined,
        onEnded: options.onEnded, onUnavailable: () => { if (!alive.aborted) onUnavailable() },
      })
    }
    return {
      initialChannelHint,
      initialTimeline,
      staged: loadInitialTimeline ? {
        selectedId,
        timeline: timeline && { channel_id: timeline.channel_id, channel: timeline.channel },
        historyGeneration: timeline?.page.history_generation,
        historyConflict,
        defaultChannel: hint === null && Boolean(timeline),
      } : undefined,
      connectGate: startSocketGate(),
    }
  }

  if (!loadInitialTimeline && loadTimeline) {
    initialTimeline = startInitialTimeline({
      organizationId, accountSignal, channelHint: hint, load: loadTimeline, membershipConfirmed: options.membershipConfirmed,
      channels: initialChannels?.then(list => list === supersededRead ? networkFailure : list),
      onEnded: options.onEnded, onUnavailable: () => { if (!alive.aborted) onUnavailable() },
    })
  }

  return {
    initialChannels,
    firstTimeline,
    rereadTimeline,
    stage,
    get unavailable() { return unavailable },
    attachSession(callback: () => void) { onUnavailable = callback },
    close() {
      if (selection.signal.aborted) return
      unsubscribe?.()
      selection.abort()
      initialTimeline?.discard()
    },
  }
}
