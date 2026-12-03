/// <reference lib="dom" />
import type { PrefetchCell } from './first-paint-prefetch-config.ts'
import type { TimelineReadReason, PrefetchEvidence } from '../web/src/prefetch-evidence.ts'
import type { FetchGet, PageCapture, PendingSnapshot, RequestStart, RunCapture } from './first-paint-1343-capture.ts'

type CapturedCall = {
  path: string
  rawPathname: string
  search: string
  method: string
  start: number
  headersEnd: number
  end: number | null
  status: number
  abortedAt?: number
}

type PhaseProbe = {
  beginPhase(options: {
    expectedOrg: string; expectedChannel: string; expectedUrlPrefix: string; snapshotPreviousRows: boolean
  }): void
  apiCalls: CapturedCall[]
  positioningReleasedMs: number | null
  wsSubscribeSentMs: number | null
  wsSubscribedMs: number | null
}

type TimedEvidence = { time: number; event: PrefetchEvidence }
type BrowserCapture = typeof globalThis & {
  __fp345: PhaseProbe
  __fpPrefetch: TimedEvidence[]
  __fukulowPrefetchEvidence: (event: PrefetchEvidence, request?: RequestInit) => void
  __fp1343Capture?: {
    begin(): void
    cancel(at: number): void
    pending(channel: string): PendingSnapshot
    read(targetTimeline: string): Omit<PageCapture, 'cancel'>
  }
}

export function installPrefetchEvidence() {
  const w = globalThis as BrowserCapture
  w.__fpPrefetch = []
  const starts: RequestStart[] = []
  const fetchGets: FetchGet[] = []
  const requestIds = new WeakMap<RequestInit, number>()
  const aborted = new Set<number>()
  const controllers: Extract<PrefetchEvidence, { kind: 'controller' }>[] = []
  // Each fresh page dispatches one measured intent. Keep that identity through the cancel window.
  const intentId = 1
  let startedAt = 0
  let attempt = 0
  let cancelledAt: number | null = null
  w.__fukulowPrefetchEvidence = (event, request) => {
    const time = performance.now()
    w.__fpPrefetch.push({ time, event })
    if (event.kind === 'controller') controllers.push(event)
    if (event.kind === 'request' && event.state === 'aborted') aborted.add(event.id)
    if (event.kind !== 'request' || event.state !== 'started') return
    const url = new URL(event.path, location.href).href
    if (request) requestIds.set(request, event.id)
    starts.push({
      id: event.id, url, reason: event.reason, purpose: event.purpose, at: time,
      lineage: event.purpose === 'speculative' && startedAt > 0 ? { intentId, attempt: ++attempt } : null,
      afterCancel: cancelledAt !== null, aborted: false,
    })
  }
  w.__fp1343Capture = {
    begin() { startedAt = performance.now() },
    cancel(at) { cancelledAt = at },
    pending(channel) {
      const work = { timers: 0, callbacks: 0, queuedFetches: 0, inFlight: 0 }
      for (const controller of controllers) {
        const state = controller.pending(channel)
        work.timers += state.timers
        work.callbacks += state.callbacks
        work.queuedFetches += state.queuedFetches
        work.inFlight += state.inFlight
      }
      return { ...work, intentId, at: performance.now(), controllers: controllers.length }
    },
    read(targetTimeline) {
      const endedAt = performance.now()
      return { version: 1, intentId, startedAt, cancelledAt, endedAt, wallEndMs: performance.timeOrigin + endedAt,
        targetTimeline: new URL(targetTimeline, location.href).href,
        requests: starts.map(request => ({ ...request, aborted: aborted.has(request.id) })), fetchGets }
    },
  }
  const fetch = w.fetch.bind(w)
  w.fetch = (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    if (method === 'GET' && /^https?:$/.test(url.protocol)) {
      url.hash = ''
      fetchGets.push({
        url: url.href, requestId: (init && requestIds.get(init)) ?? null,
        reason: url.origin === location.origin && /^\/assets\/fukulow_client_core_bg-[\w-]+\.wasm$/.test(url.pathname) ? 'wasm' : null,
      })
    }
    return fetch(input, init)
  }
}

export async function firstVisitIntentInPage({ org, channel, selector, cell }: {
  org: string; channel: string; selector: string; cell: PrefetchCell
}) {
  const button = document.querySelector<HTMLButtonElement>(selector)
  const { __fp345: probe, __fp1343Capture: capture } = globalThis as BrowserCapture
  const moveTarget = cell.intentCancel === 'move'
    ? Array.from(document.querySelectorAll<HTMLButtonElement>('li.channel-list__item .ui-list-row-group:not(.ui-list-row-group--topic) > button.ui-list-row')).find(row => row !== button)
    : undefined
  if (!button || !probe || (cell.intentCancel === 'move' && !moveTarget)) return
  if (cell.intentControl === 'unknown') window.dispatchEvent(new Event('online'))
  const before = location.pathname
  const path = `/o/${org}/c/${channel}`
  const pointer = { isPrimary: true, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse' }
  capture?.begin()
  const intentAt = performance.now()
  if (cell.intentControl === 'hover') button.dispatchEvent(new PointerEvent('pointerenter', pointer))
  else button.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, bubbles: true, cancelable: true }))
  await new Promise(resolve => setTimeout(resolve, cell.intentDelayMs))
  if (!button.isConnected || (moveTarget && !moveTarget.isConnected)) return
  const actionAt = performance.now()
  let atCancel: PendingSnapshot | undefined
  if (cell.intentCancel) {
    capture?.cancel(actionAt)
    // Match rev 2's press/leave on the old row. Moving also enters another row.
    if (moveTarget) button.dispatchEvent(new PointerEvent('pointermove', { ...pointer, clientX: 20 }))
    button.dispatchEvent(new PointerEvent('pointerleave', { ...pointer, relatedTarget: moveTarget ?? null }))
    moveTarget?.dispatchEvent(new PointerEvent('pointerenter', { ...pointer, relatedTarget: button }))
    atCancel = capture?.pending(channel)
  } else {
    probe.beginPhase({ expectedOrg: org, expectedChannel: channel, expectedUrlPrefix: path, snapshotPreviousRows: true })
    button.click()
  }
  return { path, before, timeline: `/api/v1/orgs/${org}/channels/${channel}/timeline`, intentAt, actionAt,
    cancelled: Boolean(cell.intentCancel), channel, atCancel }
}

type ScriptIntent = NonNullable<Awaited<ReturnType<typeof firstVisitIntentInPage>>>
type Intent = Omit<ScriptIntent, 'channel' | 'atCancel'> & Partial<Pick<ScriptIntent, 'channel' | 'atCancel'>>

export function readPrefetchEvidenceInPage(intent: Intent) {
  const w = globalThis as BrowserCapture
  const { __fp345: probe } = w
  const capture = w.__fp1343Capture
  const atEnd = intent.cancelled && intent.channel ? capture?.pending(intent.channel) : undefined
  const pageCapture = capture && { ...capture.read(intent.timeline), cancel: intent.atCancel && atEnd ? { atCancel: intent.atCancel, atEnd } : null }
  const events = w.__fpPrefetch
  const started = events.flatMap(({ time, event }) => event.kind === 'request' && event.state === 'started' ? [{ time, ...event }] : [])
  const settled = new Map(events.flatMap(({ time, event }) =>
    event.kind === 'request' && event.state !== 'started' ? [[event.id, { time, state: event.state }]] : []))
  const matched = new Set<number>()
  const gates = events.filter(({ time, event }) => time >= intent.intentAt && event.kind === 'gate')
  const afterIntent = (kind: PrefetchEvidence['kind']) => events.filter(row => row.time >= intent.intentAt && row.event.kind === kind)
  const elapsed = (time: number | null | undefined) => time == null ? null : +(time - intent.actionAt).toFixed(2)
  let firstPages = 0
  const counts: Record<string, Record<string, { started: number; completed: number; aborted: number; serverResponded: number }>> = {}
  const cancelledFirstPageCalls: { outcome: 'completed' | 'aborted' | 'failed' | 'pending'; inFlightAtCancel: boolean }[] = []
  const pages: { reason: TimelineReadReason; started: number; headers: number | null; ended: number | null; aborted: boolean }[] = []
  let requests = 0, completed = 0, aborted = 0
  for (const request of probe.apiCalls) {
    const { method, path, rawPathname, search, status, start, end, abortedAt } = request
    const tag = started.find(row => !matched.has(row.id) && row.path === rawPathname + search && row.time <= start)
    if (tag) matched.add(tag.id)
    const terminal = tag && settled.get(tag.id)
    const endedAt = terminal?.time ?? end
    const outcome = terminal?.state === 'aborted' || (abortedAt !== undefined && (end === null || abortedAt <= end))
      ? 'aborted' : endedAt === null ? 'pending' : status === 0 ? 'failed' : 'completed'
    const query = new URLSearchParams(search)
    const isPage = method === 'GET' && rawPathname === intent.timeline && !query.has('as_of_seq') && !query.has('before_position')
    const isMeasuredPage = isPage && start >= intent.intentAt
    if (isMeasuredPage) firstPages++
    let reason: TimelineReadReason
    if (tag && tag.reason !== 'normal') reason = tag.reason
    else if (start < intent.intentAt) reason = 'startup'
    else if (path.endsWith('/events') || (isMeasuredPage && firstPages > 1)) reason = 'invalidation recovery'
    else if (query.has('as_of_seq') || query.has('before_seq') || query.has('before_position')) reason = 'pagination'
    else reason = 'normal'
    const byReason = counts[`${method} ${path}`] ??= {}
    const count = byReason[reason] ??= { started: 0, completed: 0, aborted: 0, serverResponded: 0 }
    count.started++; requests++
    if (outcome === 'completed') { count.completed++; completed++ }
    if (outcome === 'aborted') { count.aborted++; aborted++ }
    if (status > 0) count.serverResponded++
    if (!isMeasuredPage) continue
    if (intent.cancelled) cancelledFirstPageCalls.push({ outcome, inFlightAtCancel: endedAt === null || endedAt > intent.actionAt })
    pages.push({ reason, started: elapsed(start)!, headers: status ? elapsed(request.headersEnd) : null, ended: elapsed(endedAt), aborted: outcome === 'aborted' })
  }
  const claims = afterIntent('claim')
  const commits = afterIntent('commit')
  return {
    ...(pageCapture && { pageCapture }),
    counts, requests, completed, aborted, firstPages, pages, cancelledFirstPageCalls,
    intentToActionMs: +(intent.actionAt - intent.intentAt).toFixed(2),
    qualified: gates.filter(row => row.event.kind === 'gate' && row.event.status === 'qualified').length,
    fast: gates.filter(row => row.event.kind === 'gate' && row.event.status === 'fast').length,
    unknown: gates.filter(row => row.event.kind === 'gate' && row.event.status === 'unknown').length,
    hits: commits.length, misses: !intent.cancelled && commits.length === 0 ? 1 : 0,
    invalidated: afterIntent('invalidated').length,
    claimMs: elapsed(claims[0]?.time),
    projectionMs: elapsed(commits[0]?.time),
    positioningReleasedMs: intent.cancelled ? null : elapsed(probe.positioningReleasedMs),
    subscribeSentMs: intent.cancelled ? null : elapsed(probe.wsSubscribeSentMs),
    subscribedMs: intent.cancelled ? null : elapsed(probe.wsSubscribedMs),
  }
}

export type PrefetchRunEvidence = Omit<ReturnType<typeof readPrefetchEvidenceInPage>, 'pageCapture'> & { capture?: RunCapture }

export function summarizePrefetchRuns(runs: readonly { prefetchEvidence?: PrefetchRunEvidence }[]) {
  const evidence = runs.flatMap(run => run.prefetchEvidence ? [run.prefetchEvidence] : [])
  if (evidence.length === 0) return
  const sum = (key: 'qualified' | 'fast' | 'unknown' | 'hits' | 'misses' | 'invalidated' | 'requests' | 'completed' | 'aborted') =>
    evidence.reduce((total, run) => total + run[key], 0)
  return {
    runs: evidence.length,
    qualified: sum('qualified'), fast: sum('fast'), unknown: sum('unknown'),
    hits: sum('hits'), misses: sum('misses'), invalidated: sum('invalidated'),
    requests: sum('requests'), completed: sum('completed'), aborted: sum('aborted'),
  }
}
