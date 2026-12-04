import { isDeepStrictEqual } from 'node:util'
import { checkStartupFaultReport } from './first-paint-eligibility.ts'
import { STARTUP_FAULT_REVISION, summarizeStartupCell, type StartupAttempt } from './first-paint-startup-cells.ts'
import { scoreStartupNavigation } from './first-paint-startup-outcome.ts'
import { followupEnd, listAndTimelineRead, startupObservation, type ObservedRead, type StartupMark } from './first-paint-startup-observation.ts'
import { faultTarget, startupCellKey, STARTUP_REHEARSAL_LABEL, type StartupCell } from './first-paint-startup-plan.ts'
import { parseStartupFault } from './first-paint-startup-fault.ts'
import { sameFault } from './first-paint-startup-treatment.ts'

type Navigation = Extract<StartupAttempt, { timelineVisibleMs: number | null }>

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const time = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const nullableTime = (value: unknown) => value === null || time(value)
const readId = (value: unknown) => value === null || (typeof value === 'string' && /^ch-\d+$/.test(value))

function observationShape(run: Navigation, cell: StartupCell) {
  const value = run.observation
  if (!record(value) || !time(value.cutoffMs) || !Array.isArray(value.marks) || !Array.isArray(value.requests)) return false
  if (!value.marks.every((mark: StartupMark) => record(mark) && typeof mark.name === 'string' &&
      time(mark.atMs) && readId(mark.id) && Array.isArray(mark.reasons) && mark.reasons.every((reason) => typeof reason === 'string'))) return false
  if (!value.requests.every((read: ObservedRead) => record(read) && typeof read.path === 'string' &&
      listAndTimelineRead(read.path, 'GET') && time(read.startMs) && nullableTime(read.headersMs) && nullableTime(read.endMs) &&
      nullableTime(read.abortedMs) && readId(read.readId))) return false
  const reconstructed = startupObservation(cell.arm, value.cutoffMs, value.marks, value.requests)
  const end = run.timelineVisibleMs === null ? run.capMs : followupEnd(run.timelineVisibleMs, reconstructed)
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
  if (value.startupFaultRevision !== STARTUP_FAULT_REVISION || value.sourceSha !== sourceSha || value.imageDigest !== imageDigest ||
      value.mode !== mode || value.label !== (mode === '--rehearsal' ? STARTUP_REHEARSAL_LABEL : undefined) ||
      value.arm !== cell.arm || value.target !== target || !sameFault(value.startupFault as typeof fault, fault) ||
      summary.pathLabel !== cell.path || summary.network !== cell.profile) return ['Report identifies a different startup cell']
  const runs = value.rawCells[startupCellKey(cell)] as StartupAttempt[]
  for (const run of runs) {
    if (!('timelineVisibleMs' in run)) continue
    if (!observationShape(run, cell)) return [`Navigation ${run.run}: malformed startup observation`]
    const { validityFailures, productOutcomes } = scoreStartupNavigation(run, fault, cell.profile, cell.arm, target)
    if (JSON.stringify([run.validityFailures, run.productOutcomes]) !== JSON.stringify([validityFailures, productOutcomes])) {
      return [`Navigation ${run.run}: recorded outcomes disagree with captured evidence`]
    }
  }
  if (!isDeepStrictEqual(summary, summarizeStartupCell(cell.path, summary.path, cell.profile, runs))) {
    return ['Startup cell summary disagrees with raw navigations']
  }
  return []
}
