import { isInitialTimelineRequest, isListRequest, isStartupRequest } from './first-paint-startup-fault.ts'
import { nearestRank } from './measure-stats.ts'
import type { ScheduleResult } from './first-paint-startup-schedule.ts'
import { readinessRead, type ObservedRead } from './first-paint-startup-observation.ts'
import { TIMELINE_GRACE_ARMED, timelineEndpoint } from './first-paint-startup-timeline-evidence.ts'

type Navigation = ScheduleResult[string]['runs'][number]
type Basis = 'measured' | 'estimate' | 'lower-bound' | 'not-measured'
type Metric = { value: number | null; basis: Basis }
const metric = (value: number | null | undefined, basis: Exclude<Basis, 'not-measured'> = 'measured'): Metric =>
  value == null ? { value: null, basis: 'not-measured' } : { value, basis }
export const TRANSPORT_GATE = 'max(Organization /me body end, L body end)'
export const CORE_GATE_BOUND = 'max(Organization /me body end, L body end, Wasm init resolved)'
export const VALIDATED_GATE = 'timelineGraceArmed'

export function startupNavigationDiagnostics(run: Navigation) {
  const observation = run.observation
  const reads = observation?.requests ?? []
  const cutoff = observation?.cutoffMs ?? run.capMs
  const timelines = reads.filter(({ path }) => timelineEndpoint(path) !== null)
  const original = timelines.find(({ path, timeline }) => isInitialTimelineRequest(path, 'GET') && (!timeline || timeline.reason === 'initial'))
  const org = original?.path.split('/')[4]
  const list = reads.find(({ path }) => isListRequest(path, 'GET') && path.split('/')[4] === org)
  const me = reads.find(({ path }) => readinessRead(path) && path.split('/')[4] === org)
  const reconcile = reads.find(({ postReadyReconcile }) => postReadyReconcile)
  const wasm = observation?.wasmInitResolvedMs
  const delivered = (read: ObservedRead | undefined) => read?.status === 200 ? read.endMs : null
  const meEnd = delivered(me)
  const listEnd = delivered(list)
  const transportAt = meEnd === null || listEnd === null ? null : Math.max(meEnd, listEnd)
  const armedAt = observation?.marks.find(({ name, timeline }) =>
    name === TIMELINE_GRACE_ARMED && !!timeline && timeline.requestId === original?.timeline?.requestId)?.atMs
  const readiness = armedAt !== undefined ? metric(armedAt) :
    metric(transportAt === null || wasm == null ? null : Math.max(transportAt, wasm), 'lower-bound')
  function margins(gate: Metric) {
    const basis = gate.basis === 'lower-bound' ? 'estimate' : 'measured'
    return {
      headersMs: metric(gate.value === null || original?.headersMs == null ? null : original.headersMs - gate.value, basis),
      bodyMs: metric(gate.value === null || original?.endMs == null ? null : original.endMs - gate.value, basis),
    }
  }
  function browserOverlap(left?: ObservedRead, right?: ObservedRead) {
    if (!left || !right) return metric(null)
    const start = Math.max(left.startMs, right.startMs)
    const endLeft = left.endMs ?? left.failedMs ?? left.abortedMs
    const endRight = right.endMs ?? right.failedMs ?? right.abortedMs
    const end = Math.min(endLeft ?? cutoff, endRight ?? cutoff)
    return metric(Math.max(0, end - start),
      (endLeft == null || endRight == null) && end >= cutoff ? 'lower-bound' : 'measured')
  }
  const second = timelines.find(({ timeline }) => timeline?.reason === 'headers-grace') ??
    timelines.find((read) => read !== original && isInitialTimelineRequest(read.path, 'GET'))
  const transfers = (run.proxyRequests ?? []).flatMap((request, index) => {
    const { path, method, transfer, outcome, timeline, endAt, startAt } = request
    if (startAt > run.timeOrigin + cutoff || (!timelineEndpoint(path) && !isStartupRequest(path, method) &&
        !readinessRead(path) && !reads.some(({ proxyRequestIndex }) => proxyRequestIndex === index))) return []
    const injection = run.injections?.find(({ requestIndex }) => requestIndex === index)
    const read = reads.find(({ proxyRequestIndex }) => proxyRequestIndex === index)
    const fromOrigin = (at: number | null | undefined) => at == null ? null : at - run.timeOrigin
    const kind = injection?.fault.kind === 'delay' ? 'held' : injection?.fault.kind === 'hang' ? 'hang' :
      transfer?.upstreamDispatchAt != null ? 'streamed' : 'local'
    const upstreamComplete = transfer?.upstreamCompleteAt != null
    const downstreamComplete = request.bodyEndAt !== null
    return [{
      proxyRequestIndex: index, path, timeline: timeline ?? null, kind, outcome,
      injection: injection ?? null,
      upstreamDispatchMs: metric(fromOrigin(transfer?.upstreamDispatchAt)),
      upstreamCompletionMs: metric(fromOrigin(transfer?.upstreamCompleteAt)),
      upstreamBodyBytes: metric(transfer?.upstreamBodyBytes,
        upstreamComplete || transfer?.upstreamDispatchAt === null ? 'measured' : 'lower-bound'),
      downstreamBodyBytes: metric(transfer?.downstreamBodyBytes,
        downstreamComplete || request.headersAt === null ? 'measured' : 'lower-bound'),
      browserAbortSignalMs: metric(read?.abortedMs), browserFailureMs: metric(read?.failedMs),
      proxyCancellationMs: metric(outcome === 'client-abort' ? fromOrigin(endAt) : null),
      proxyTeardownMs: metric(outcome === 'released' ? fromOrigin(endAt) : null),
    }]
  })
  function upstreamWindow(read: ObservedRead | undefined) {
    const row = transfers.find(({ proxyRequestIndex }) => proxyRequestIndex === read?.proxyRequestIndex)
    if (row?.upstreamDispatchMs.value == null) return undefined
    return { start: row.upstreamDispatchMs.value, end: row.upstreamCompletionMs.value }
  }
  const one = upstreamWindow(original)
  const two = upstreamWindow(second)
  const upstreamOverlap = one && two
    ? one.end !== null && two.end !== null
      ? metric(Math.max(0, Math.min(one.end, two.end) - Math.max(one.start, two.start))) : metric(null)
    : metric(null)
  return {
    a11StartMs: metric(reconcile?.startMs), a11EndMs: metric(reconcile?.endMs),
    a11DurationMs: metric(reconcile?.endMs != null ? reconcile.endMs - reconcile.startMs : null),
    listTimelineOverlapMs: browserOverlap(list, original),
    timelineOverlapMs: browserOverlap(original, second), proxyUpstreamTimelineOverlapMs: upstreamOverlap,
    a11OriginalTimelineOverlapMs: browserOverlap(reconcile, original),
    a11SecondTimelineOverlapMs: browserOverlap(reconcile, second),
    margins: {
      transport: { gateMs: metric(transportAt), source: TRANSPORT_GATE, ...margins(metric(transportAt)) },
      readiness: { gateMs: readiness, source: armedAt !== undefined ? VALIDATED_GATE : CORE_GATE_BOUND, ...margins(readiness) },
    },
    transfers,
  }
}

export function summarizeMetrics(values: Metric[]) {
  return Object.fromEntries((['measured', 'estimate', 'lower-bound', 'not-measured'] as const).flatMap((basis) => {
    const matching = values.filter((value) => value.basis === basis)
    const observed = matching.flatMap(({ value }) => value === null ? [] : [value])
    return matching.length ? [[basis, { count: matching.length, p50: observed.length ? nearestRank(observed, 50) : null,
      p95: observed.length ? nearestRank(observed, 95) : null }]] : []
  }))
}

export function summarizeStartupDiagnostics(runs: Navigation[]) {
  const rows = runs.map(startupNavigationDiagnostics)
  const transfers = rows.flatMap(({ transfers }) => transfers)
  const kinds = ['streamed', 'held', 'hang', 'local'] as const
  return {
    a11StartMs: summarizeMetrics(rows.map(({ a11StartMs }) => a11StartMs)),
    a11EndMs: summarizeMetrics(rows.map(({ a11EndMs }) => a11EndMs)),
    a11DurationMs: summarizeMetrics(rows.map(({ a11DurationMs }) => a11DurationMs)),
    listTimelineOverlapMs: summarizeMetrics(rows.map(({ listTimelineOverlapMs }) => listTimelineOverlapMs)),
    timelineOverlapMs: summarizeMetrics(rows.map(({ timelineOverlapMs }) => timelineOverlapMs)),
    proxyUpstreamTimelineOverlapMs: summarizeMetrics(rows.map(({ proxyUpstreamTimelineOverlapMs }) => proxyUpstreamTimelineOverlapMs)),
    a11OriginalTimelineOverlapMs: summarizeMetrics(rows.map(({ a11OriginalTimelineOverlapMs }) => a11OriginalTimelineOverlapMs)),
    a11SecondTimelineOverlapMs: summarizeMetrics(rows.map(({ a11SecondTimelineOverlapMs }) => a11SecondTimelineOverlapMs)),
    transportMargins: {
      source: TRANSPORT_GATE,
      headersMs: summarizeMetrics(rows.map(({ margins }) => margins.transport.headersMs)),
      bodyMs: summarizeMetrics(rows.map(({ margins }) => margins.transport.bodyMs)),
    },
    readinessMarginsBySource: Object.fromEntries([VALIDATED_GATE, CORE_GATE_BOUND].map((source) => {
      const matching = rows.map(({ margins }) => margins.readiness).filter((row) => row.source === source)
      return [source, {
        gateMs: summarizeMetrics(matching.map(({ gateMs }) => gateMs)),
        headersMs: summarizeMetrics(matching.map(({ headersMs }) => headersMs)),
        bodyMs: summarizeMetrics(matching.map(({ bodyMs }) => bodyMs)),
      }]
    })),
    transfers: Object.fromEntries(kinds.map((kind) => {
      const matching = transfers.filter((row) => row.kind === kind)
      return [kind, {
        streams: matching.length,
        upstreamDispatchMs: summarizeMetrics(matching.map(({ upstreamDispatchMs }) => upstreamDispatchMs)),
        upstreamCompletionMs: summarizeMetrics(matching.map(({ upstreamCompletionMs }) => upstreamCompletionMs)),
        upstreamBodyBytes: summarizeMetrics(matching.map(({ upstreamBodyBytes }) => upstreamBodyBytes)),
        downstreamBodyBytes: summarizeMetrics(matching.map(({ downstreamBodyBytes }) => downstreamBodyBytes)),
        browserAbortSignalMs: summarizeMetrics(matching.map(({ browserAbortSignalMs }) => browserAbortSignalMs)),
        browserFailureMs: summarizeMetrics(matching.map(({ browserFailureMs }) => browserFailureMs)),
        proxyCancellationMs: summarizeMetrics(matching.map(({ proxyCancellationMs }) => proxyCancellationMs)),
        proxyTeardownMs: summarizeMetrics(matching.map(({ proxyTeardownMs }) => proxyTeardownMs)),
      }]
    })),
    serverWork: metric(null),
    browserReceivedBodyBytes: metric(null),
  }
}
