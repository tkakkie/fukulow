import { isDeepStrictEqual } from 'node:util'
import { checkStartupFaultReport } from './first-paint-eligibility.ts'
import { STARTUP_FAULT_REVISION, summarizeStartupCell, type StartupAttempt } from './first-paint-startup-cells.ts'
import { scoreStartupNavigation } from './first-paint-startup-outcome.ts'
import { followupEnd, listAndTimelineRead, readinessRead, startupObservation, type ObservedRead, type StartupMark } from './first-paint-startup-observation.ts'
import { faultLabel, faultTarget, startupCellKey, STARTUP_PINS, STARTUP_REHEARSAL_LABEL, type StartupCell } from './first-paint-startup-plan.ts'
import { parseStartupFault, type ProxyRequest } from './first-paint-startup-fault.ts'
import { typedTimelineMark, validTimelineMark, timelineEndpoint, validTimelineTag } from './first-paint-startup-timeline-evidence.ts'
import { sameFault } from './first-paint-startup-treatment.ts'

type Navigation = Extract<StartupAttempt, { timelineVisibleMs: number | null }>

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const time = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const nullableTime = (value: unknown) => value === null || time(value)
const readId = (value: unknown) => value === null || (typeof value === 'string' && /^ch-\d+$/.test(value))

function transferShape(request: ProxyRequest) {
  const { timeline, transfer, headersAt, bodyEndAt, upstreamMs, startAt, endAt } = request
  if (timeline !== null && (!validTimelineTag(timeline) || timeline.endpoint !== timelineEndpoint(request.path))) return false
  if (request.upgrade) return true
  if (!record(transfer)) return false
  const { upstreamDispatchAt, upstreamCompleteAt, upstreamBodyBytes, downstreamBodyBytes } = transfer
  if (!nullableTime(upstreamDispatchAt) || !nullableTime(upstreamCompleteAt) ||
      !Number.isSafeInteger(upstreamBodyBytes) || upstreamBodyBytes < 0 ||
      !Number.isSafeInteger(downstreamBodyBytes) || downstreamBodyBytes < 0) return false
  if (upstreamDispatchAt === null && (upstreamCompleteAt !== null || upstreamBodyBytes !== 0)) return false
  if (upstreamDispatchAt !== null && (upstreamDispatchAt < startAt || (endAt !== null && upstreamDispatchAt > endAt) ||
      downstreamBodyBytes > upstreamBodyBytes)) return false
  if (upstreamCompleteAt !== null && (upstreamDispatchAt === null || upstreamCompleteAt < upstreamDispatchAt ||
      (endAt !== null && upstreamCompleteAt > endAt) || upstreamMs === null ||
      Math.abs(upstreamMs - (upstreamCompleteAt - upstreamDispatchAt)) > 0.01)) return false
  return (upstreamCompleteAt === null) === (upstreamMs === null) &&
    (headersAt !== null || downstreamBodyBytes === 0) &&
    (bodyEndAt === null || upstreamDispatchAt === null || (upstreamCompleteAt !== null && upstreamBodyBytes === downstreamBodyBytes))
}

function observationShape(run: Navigation, cell: StartupCell) {
  const value = run.observation
  if (!record(value) || !time(value.cutoffMs) || !nullableTime(value.wasmInitResolvedMs) ||
      !Array.isArray(value.marks) || !Array.isArray(value.requests)) return false
  if (!value.marks.every((mark: StartupMark) => record(mark) && typeof mark.name === 'string' &&
      time(mark.atMs) && readId(mark.id) && Array.isArray(mark.reasons) && mark.reasons.every((reason) => typeof reason === 'string') &&
      (typedTimelineMark(mark.name) || mark.timeline !== undefined ? validTimelineMark(mark.name, mark.timeline) : true))) return false
  const proxies = new Set<number>()
  const timelineIds = new Set<string>()
  for (const read of value.requests as ObservedRead[]) {
    if (!record(read) || typeof read.path !== 'string' ||
        (!listAndTimelineRead(read.path, 'GET') && !readinessRead(read.path)) ||
        !time(read.startMs) || !nullableTime(read.headersMs) || !nullableTime(read.endMs) || !nullableTime(read.abortedMs) ||
        !nullableTime(read.failedMs) || !readId(read.readId) ||
        !(read.status === null || (Number.isInteger(read.status) && read.status! >= 100 && read.status! <= 599)) ||
        !(read.failure === null || typeof read.failure === 'string')) return false
    if (read.timeline !== null) {
      if (!validTimelineTag(read.timeline) || timelineEndpoint(read.path) !== read.timeline.endpoint ||
          timelineIds.has(read.timeline.requestId)) return false
      timelineIds.add(read.timeline.requestId)
      const related = value.marks.filter((mark) => mark.timeline?.requestId === read.timeline!.requestId)
      if (related.some(({ timeline }) => timeline?.endpoint !== read.timeline!.endpoint ||
          timeline.attempt !== read.timeline!.attempt || timeline.reason !== read.timeline!.reason)) return false
    }
    if (read.proxyRequestIndex !== null) {
      const index = read.proxyRequestIndex
      if (index === undefined || !Number.isInteger(index) || proxies.has(index)) return false
      const proxy = run.proxyRequests[index]
      if (!proxy || proxy.path !== read.path || proxy.method !== 'GET' ||
          !isDeepStrictEqual(proxy.timeline, read.timeline)) return false
      proxies.add(index)
    }
  }
  const reconstructed = startupObservation(cell.arm, value.cutoffMs, value.marks, value.requests, value.wasmInitResolvedMs)
  const end = run.timelineVisibleMs === null ? run.capMs : followupEnd(run.timelineVisibleMs)
  return value.cutoffMs === end && isDeepStrictEqual(value, reconstructed)
}

export function checkStagedStartupReport(
  value: unknown, cell: StartupCell, mode: '--rehearsal' | '--formal', sourceSha: string, imageDigest: string | undefined,
  requireComplete = true,
) {
  const failures = checkStartupFaultReport(value, requireComplete, true)
  if (failures.length) return failures
  if (!record(value) || !Array.isArray(value.summaries) || !record(value.rawCells)) return ['Missing startup report']
  const target = faultTarget(cell)
  const fault = parseStartupFault(cell.fault)!
  const [summary] = value.summaries
  if (value.startupFaultRevision !== STARTUP_FAULT_REVISION || sourceSha !== STARTUP_PINS[cell.arm] ||
      value.sourceSha !== sourceSha || value.imageDigest !== imageDigest || value.image !== imageDigest ||
      value.faultMode !== cell.faultMode || value.faultLabel !== faultLabel(cell.faultMode, target === 'timeline') ||
      value.mode !== mode || value.label !== (mode === '--rehearsal' ? STARTUP_REHEARSAL_LABEL : undefined) ||
      value.arm !== cell.arm || value.target !== target || !sameFault(value.startupFault as typeof fault, fault) ||
      summary.pathLabel !== cell.path || summary.network !== cell.profile) return ['Report identifies a different startup cell']
  const runs = value.rawCells[startupCellKey(cell)] as StartupAttempt[]
  for (const run of runs) {
    if (!('timelineVisibleMs' in run)) continue
    if (!run.proxyRequests.every(transferShape)) return [`Navigation ${run.run}: malformed proxy transfer evidence`]
    if (!observationShape(run, cell)) return [`Navigation ${run.run}: malformed startup observation`]
    const { validityFailures, productOutcomes } = scoreStartupNavigation(run, fault, cell.profile, cell.arm, target, cell.faultMode)
    if (JSON.stringify([run.validityFailures, run.productOutcomes]) !== JSON.stringify([validityFailures, productOutcomes])) {
      return [`Navigation ${run.run}: recorded outcomes disagree with captured evidence`]
    }
  }
  if (!isDeepStrictEqual(summary, summarizeStartupCell(cell.path, summary.path, cell.profile, runs))) {
    return ['Startup cell summary disagrees with raw navigations']
  }
  return []
}
