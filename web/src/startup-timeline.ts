import { type ChannelList, type getInitialTimeline, type InitialTimelineResponse, type InitialTimelineSnapshot, type Result, type StartupTimelineRequest } from './api'
import { markPerformance, STARTUP_MARKS } from './channels'
import { createRequestDeadlines } from './request-deadlines'

// Provisional until the pre-registered #1367 measurement tunes the grace.
const TIMELINE_HEADERS_GRACE_MS = 250
const TIMELINE_DEADLINE_MS = 10_000
const networkFailure = { ok: false, kind: 'network' } as const
let nextReadId = 0

type Response = Result<InitialTimelineResponse>
type Attempt = {
  channelId: string | null
  request: StartupTimelineRequest
  issued: boolean
  headers: boolean
  settled: boolean
  grantRetired?: boolean
  result?: Response
}
const isSequence = (value: number) => Number.isSafeInteger(value) && value >= 0
const activeOrdinary = (channel: { kind: string; archived: boolean }) => channel.kind === 'channel' && channel.archived === false
export const isStartupChannelDenial = (result: Response | undefined) =>
  result?.ok === false && result.kind === 'http' && result.status === 404 && result.error === 'channel not found'
export const isStartupHistoryConflict = (result: Response | undefined) =>
  result?.ok === false && result.kind === 'http' && result.status === 409 && result.error === 'history_generation_changed'

function eligibleChannel(timeline: InitialTimelineSnapshot, channelId: string | null, fallback: boolean) {
  const channel = timeline.channel
  const requiresActiveOrdinary = fallback || channelId === null
  return channel && typeof timeline.channel_id === 'string' &&
    (channelId === null || channelId === timeline.channel_id) &&
    (channel.kind === 'dm' || channel.kind === 'channel') && typeof channel.archived === 'boolean' &&
    (!requiresActiveOrdinary || activeOrdinary(channel))
}

function wellFormedPage(timeline: InitialTimelineSnapshot) {
  const { page, authors } = timeline
  return Array.isArray(page?.items) && page.items.every(item =>
    item?.kind === 'message' ? item.message?.channel_id === timeline.channel_id
      : item?.kind === 'topic' && item.topic?.latest_message?.channel_id === timeline.channel_id) &&
    Array.isArray(authors?.identities) && authors.identities.every(identity =>
      typeof identity?.id === 'string' && typeof identity.name === 'string' && typeof identity.deactivated === 'boolean') &&
    typeof page.history_generation === 'string' && typeof page.has_more === 'boolean' &&
    isSequence(page.as_of_seq) && isSequence(page.observed_seq) && isSequence(timeline.read_seq)
}

function validate(result: Response, channelId: string | null, fallback: boolean): Response {
  if (!result.ok) return result
  const timeline = result.data?.timeline
  if (timeline === null) return channelId === null && !fallback ? result : networkFailure
  return timeline && eligibleChannel(timeline, channelId, fallback) && wellFormedPage(timeline) ? result : networkFailure
}

export function startStartupTimeline(options: {
  organizationId: string
  hint: string | null
  accountSignal: AbortSignal
  selectionSignal: AbortSignal
  load: typeof getInitialTimeline
  report(result: Response, transportCurrent: boolean): void
}) {
  const { hint, accountSignal, selectionSignal } = options
  const deadlines = createRequestDeadlines()
  const raceTransport = new AbortController()
  const discardedBeforePick = new Set<string>()
  let list: ChannelList | undefined
  let grace: ReturnType<typeof setTimeout> | undefined
  let ready = false
  let claimed = false
  let scheduled = false
  let second: Attempt | undefined
  let explicitDenial: Response | undefined
  let onLateDenial: ((id: string) => boolean) | undefined
  let resolve!: () => void
  const decision = new Promise<void>(done => { resolve = done })
  const cancelGrace = () => { clearTimeout(grace); grace = undefined }
  selectionSignal.addEventListener('abort', () => { cancelGrace(); resolve() }, { once: true })

  function settle(attempt: Attempt, raw: Response, transportCurrent: boolean, timedOut = false) {
    options.report(raw, transportCurrent)
    if (!transportCurrent) return
    const fallback = attempt.request.reason === 'headers-grace'
    const result = validate(raw, attempt.channelId, fallback)
    if (fallback) {
      const outcome = timedOut ? 'deadline' : result.ok ? 'authorized' : result.kind === 'http' ? result.status
        : raw.ok ? 'ineligible' : 'failed'
      markPerformance(STARTUP_MARKS.timelineFallbackOutcome, { ...attempt.request, outcome })
    }
    const deniedId = isStartupChannelDenial(result) ? attempt.channelId : null
    if (claimed) {
      if (deniedId !== null && !attempt.grantRetired && onLateDenial?.(deniedId)) discardedBeforePick.add(deniedId)
      return
    }
    if (selectionSignal.aborted) return
    if (deniedId !== null) {
      if (attempt.grantRetired) return
      if (hint !== null) explicitDenial = result
      discardedBeforePick.add(deniedId)
    }
    attempt.result = result
    cancelGrace()
    schedule()
  }

  function issue(reason: StartupTimelineRequest['reason'], channelId: string | null, generation?: string): Attempt {
    const request: StartupTimelineRequest = { requestId: `tl-${++nextReadId}`, endpoint: 'initial-timeline', attempt: reason === 'initial' ? 1 : 2, reason }
    const attempt: Attempt = { request, channelId, issued: false, headers: false, settled: false }
    const reread = reason === 'generation-mismatch'
    const transport = reread ? new AbortController() : raceTransport
    const signal = AbortSignal.any([accountSignal, transport.signal])
    const deadline = reread ? deadlines.start(undefined, {
      signal, timeoutMs: TIMELINE_DEADLINE_MS,
      onTimeout() {
        settle(attempt, networkFailure, true, true)
        transport.abort()
      },
    }) : undefined
    if (reason === 'headers-grace') markPerformance(STARTUP_MARKS.timelineFallbackStart, request)
    if (reason === 'generation-mismatch') markPerformance(STARTUP_MARKS.timelineReread, { ...request, reasons: [reason] })
    const onHeaders = () => {
      if (signal.aborted || selectionSignal.aborted || attempt.headers) return
      attempt.headers = true
      markPerformance(STARTUP_MARKS.timelineHeaders, request)
      if (reason === 'initial') cancelGrace()
    }
    const receive = (result: Response) => {
      deadline?.clear()
      attempt.settled = true
      if (!reread && original.settled && (!second || second.settled)) raceDeadline.clear()
      settle(attempt, result, !signal.aborted)
    }
    void Promise.resolve().then(() => {
      if (signal.aborted || selectionSignal.aborted) return networkFailure
      attempt.issued = true
      return options.load(options.organizationId, { channel_id: channelId ?? undefined, history_generation: generation },
        undefined, signal, { request, onHeaders })
    }).then(receive, () => receive(networkFailure))
    return attempt
  }

  const original = issue('initial', hint)
  const raceDeadline = deadlines.start(undefined, {
    signal: accountSignal, timeoutMs: TIMELINE_DEADLINE_MS,
    onTimeout() {
      if (!original.settled) settle(original, networkFailure, true, true)
      if (second && !second.settled) settle(second, networkFailure, true, true)
      raceTransport.abort()
    },
  })

  function target() {
    if (!ready || claimed || original.headers || original.settled || second ||
      selectionSignal.aborted || raceTransport.signal.aborted || !list) return
    return list.channels.find(c => c && typeof c.id === 'string' && (hint === null || c.id === hint) &&
      !discardedBeforePick.has(c.id) && activeOrdinary(c))
  }

  function usable(attempt: Attempt) {
    const result = attempt.result
    if (!result?.ok) return false
    const timeline = result.data.timeline
    return timeline === null || (!discardedBeforePick.has(timeline.channel_id) &&
      (list === undefined || timeline.page.history_generation === list.history_generation))
  }

  function winner() {
    if (explicitDenial) return
    const rereading = second?.request.reason === 'generation-mismatch'
    if (rereading) return second && (isStartupHistoryConflict(second.result) || usable(second)) ? second : undefined
    if (isStartupHistoryConflict(original.result)) return original
    if (second && isStartupHistoryConflict(second.result)) return second
    if (usable(original)) return original
    if (second && usable(second)) return second
  }

  function schedule() {
    if (!ready || scheduled || claimed || selectionSignal.aborted) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (claimed || selectionSignal.aborted) return
      if (explicitDenial || winner()) return resolve()
      if (original.result) {
        if (second && !second.result) return
        const timeline = original.result.ok ? original.result.data.timeline : null
        if (!second && timeline && !discardedBeforePick.has(timeline.channel_id) &&
          list && timeline.page.history_generation !== list.history_generation) {
          second = issue('generation-mismatch', hint, list.history_generation)
          return
        }
        return resolve()
      }
      if (grace !== undefined || !target()) return
      markPerformance(STARTUP_MARKS.timelineGraceArmed, original.request)
      grace = setTimeout(() => {
        grace = undefined
        const channel = target()
        if (channel) second = issue('headers-grace', channel.id, list?.history_generation)
      }, TIMELINE_HEADERS_GRACE_MS)
    })
  }

  return {
    acceptList(value: ChannelList) { if (!claimed) { list = value; schedule() } },
    wait() { ready = true; schedule(); return decision },
    discardedBeforePick,
    attachSession(callback: (id: string) => boolean) { onLateDenial = callback },
    retireGrant(id: string) {
      if (original.channelId === id) original.grantRetired = true
      if (second?.channelId === id) second.grantRetired = true
    },
    claim() {
      if (claimed) return
      claimed = true
      cancelGrace()
      const active = !selectionSignal.aborted
      const chosen = active ? winner() : undefined
      const result = active ? explicitDenial ?? chosen?.result : undefined
      for (const attempt of [original, second]) {
        if (second?.issued && attempt?.issued && attempt !== chosen) {
          markPerformance(STARTUP_MARKS.timelineLoserRetired, { ...attempt.request, settled: attempt.settled })
        }
        if (attempt) attempt.result = undefined
      }
      const fallbackList = chosen?.request.reason === 'headers-grace' ? list : undefined
      list = undefined
      return { result, usedSecond: second !== undefined, fallbackList }
    },
  }
}

export function startupOrdinaryRead(attempt: 2 | 3): StartupTimelineRequest {
  return { requestId: `tl-${++nextReadId}`, endpoint: 'timeline', attempt, reason: attempt === 2 ? 'legacy-fallback' : 'startup-recovery' }
}
