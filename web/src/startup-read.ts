import { supersededRead } from './activity-target'
import { isOrganizationUnavailable, isSessionEnded, type ChannelList, type getInitialTimeline, type getStartupChannels, type listTimeline, type Result, type TimelinePage } from './api'
import { markChannelsRead, markPerformance, STARTUP_MARKS } from './channels'
import { startInitialTimeline, type InitialTimeline } from './initial-timeline'
import type { Navigation } from './navigation'
import type { NavigationTarget } from './navigation-url'
import { createRequestDeadlines } from './request-deadlines'
import { isStartupChannelDenial, isStartupHistoryConflict, startStartupTimeline, startupOrdinaryRead } from './startup-timeline'
import { completeCountFields } from './unread-counts'

const networkFailure = { ok: false, kind: 'network' } as const
const SOCKET_GRACE_MS = 1_000

export type StartupChannels = Promise<Result<ChannelList> | typeof supersededRead>

export function startInitialSelection(options: {
  organizationId: string
  route(): NavigationTarget | null
  navigation?: Pick<Navigation, 'subscribe' | 'get' | 'replaceStartupDefault'>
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
  let claimedDefault: string | undefined
  let routeHint = hint
  const unsubscribe = options.navigation?.subscribe(() => {
    const next = initialChannelHint()
    if (next === routeHint) return
    routeHint = next
    if (next === claimedDefault && options.navigation?.get().focus === 'composer-if-unfocused') return
    timelineSelection.abort()
    initialTimeline?.select(next)
  })

  function report<T>(result: Result<T>, timeline = false, transportCurrent = true) {
    // As in C6, selection and deadline fences do not retire the Account Session.
    if (accountSignal.aborted) return result
    if (isSessionEnded(result)) options.onEnded()
    else if (transportCurrent && !alive.aborted && (isOrganizationUnavailable(result) ||
      (timeline && !timelineAlive.aborted && !result.ok && result.kind === 'http' && result.status === 403))) {
      unavailable = true
      timelineSelection.abort()
      onUnavailable()
    }
    return result
  }

  function bounded<T>(load: (signal: AbortSignal) => Promise<Result<T>>, lifetime: AbortSignal) {
    const transport = new AbortController()
    const signal = AbortSignal.any([accountSignal, transport.signal])
    const request = Promise.resolve().then(() => load(signal)).then(result => report(result)).catch(() => networkFailure)
    const result = deadlines.wait(request, networkFailure as Result<T>, {
      signal, timeoutMs: 10_000,
      onTimeout() { transport.abort(); return networkFailure },
    })
    // A retired selection stops waiting, while the transport remains bounded and can report C6.
    return { result: deadlines.wait(result, networkFailure, { signal: lifetime }), abort: () => transport.abort() }
  }

  const listReplacement = new AbortController()
  let listReadId: string | undefined
  let listSettled = !loadStartup
  const list = loadStartup && bounded(async signal => {
    listReadId = markChannelsRead(['initial', 'startup-list'])
    try { return await loadStartup(organizationId, undefined, signal, listReadId) }
    finally { listSettled = true }
  }, AbortSignal.any([alive, listReplacement.signal]))
  const listResult = list?.result.then(result => {
    listSettled = true
    if (listReplacement.signal.aborted) return supersededRead
    if (!result.ok) return result
    const data = result.data?.channel_list
    if (!Array.isArray(data?.channels) || typeof data.history_generation !== 'string' ||
        !data.history_generation || !completeCountFields(data)) return networkFailure
    timelineRead?.acceptList(data)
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

  const timelineRead = loadInitialTimeline && startStartupTimeline({
    organizationId, hint, accountSignal, selectionSignal: timelineAlive, load: loadInitialTimeline,
    report: (result, transportCurrent) => report(result, true, transportCurrent),
  })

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

  function stage() {
    const claim = timelineRead?.claim()
    const result = claim?.result
    const timeline = result?.ok ? result.data.timeline ?? undefined : undefined
    const selectedId = initialChannelHint() ?? timeline?.channel_id ?? null
    const historyConflict = isStartupHistoryConflict(result)
    claimedDefault = hint === null ? timeline?.channel_id : undefined
    let prefetched: Result<TimelinePage> | undefined
    if (timeline && timeline.channel_id === selectedId) {
      prefetched = { ok: true, data: { ...timeline.page, authors: timeline.authors } }
    } else if (result?.ok === false && isStartupChannelDenial(result)) {
      // Preserve the scoped denial for the selected Channel's C9 transition.
      prefetched = result
    }
    const useLegacy = Boolean(loadTimeline && selectedId && !prefetched && !historyConflict && !claim?.usedSecond)
    const ordinaryAttempt = claim?.usedSecond || useLegacy ? 3 : 2
    let fallbackList = claimedDefault !== undefined ? claim?.fallbackList : undefined
    if (loadTimeline && timelineRead && selectedId && (prefetched || useLegacy)) {
      initialTimeline = startInitialTimeline({
        organizationId, accountSignal, channelHint: selectedId, prefetched, load: loadTimeline,
        request: useLegacy && !timelineAlive.aborted ? startupOrdinaryRead(2) : undefined,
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
        defaultChannel: claimedDefault !== undefined,
        root: hint === null,
        consumeFallbackList(data: object) {
          const reused = data === fallbackList
          fallbackList = undefined
          return reused
        },
        discardedBeforePick: timelineRead?.discardedBeforePick,
        onDefaultChanged: (previous: string | null, next: string | null) => {
          options.navigation?.replaceStartupDefault(organizationId, previous, next)
        },
        observeDenials: timelineRead?.attachSession,
        retireGrant: timelineRead?.retireGrant,
        ordinaryBootstrap: () => startupOrdinaryRead(ordinaryAttempt),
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
    waitForTimeline: timelineRead?.wait,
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
