import { summarizePrefetchRuns, type PrefetchRunEvidence } from './first-paint-prefetch.ts'
import type { ChannelFirstVisitRunMetrics } from '../web/scripts/first-paint-scenarios-summary.ts'
import { record } from './first-paint-1343-results.ts'
import type { Cell } from './first-paint-1343-cells.ts'

export type Check = {
  id: string
  status: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'UNVERIFIABLE'
  detail: string
}

const countFields = ['started', 'completed', 'aborted', 'serverResponded'] as const
const runCounts = ['requests', 'completed', 'aborted', 'firstPages', 'qualified', 'fast', 'unknown', 'hits', 'misses', 'invalidated'] as const
const reasons = ['normal', 'speculative', 'pagination', 'invalidation recovery', 'startup'] as const
const timings = ['claimMs', 'projectionMs', 'positioningReleasedMs', 'subscribeSentMs', 'subscribedMs'] as const
type Counts = PrefetchRunEvidence['counts']

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function numberOrNull(value: unknown) {
  return value === null || Number.isFinite(value)
}

export function capturedEvidence(run: ChannelFirstVisitRunMetrics): PrefetchRunEvidence | undefined {
  const e: unknown = run?.prefetchEvidence
  if (!record(e) || !runCounts.every(key => count(e[key])) || !timings.every(key => numberOrNull(e[key])) ||
      !Number.isFinite(e.intentToActionMs) || !record(e.counts) || !Array.isArray(e.pages) ||
      !Array.isArray(e.cancelledFirstPageCalls) ||
      !e.pages.every(page => record(page) && reasons.some(reason => reason === page.reason) &&
        Number.isFinite(page.started) && numberOrNull(page.headers) && numberOrNull(page.ended) && typeof page.aborted === 'boolean') ||
      !Object.values(e.counts).every(byReason => record(byReason) &&
        Object.entries(byReason).every(([key, counts]) => reasons.some(reason => reason === key) &&
          record(counts) && countFields.every(field => count(counts[field]))))) return

  const evidence = e as PrefetchRunEvidence
  const totals = totalPaths(evidence.counts)
  const total = (field: typeof countFields[number]) => Object.values(totals).reduce((sum, row) => sum + row[field], 0)
  if (total('started') !== evidence.requests || total('completed') !== evidence.completed ||
      total('aborted') !== evidence.aborted || evidence.pages.length !== evidence.firstPages) return
  return evidence
}

function emptyCounts() {
  return { started: 0, completed: 0, aborted: 0, serverResponded: 0 }
}

export function totalPaths(counts: Counts) {
  return Object.fromEntries(Object.entries(counts).map(([path, reasons]) => {
    const total = emptyCounts()
    for (const outcome of Object.values(reasons)) {
      for (const field of countFields) total[field] += outcome[field]
    }
    return [path, total]
  }))
}

export function summarizeTraffic(evidence: readonly PrefetchRunEvidence[]) {
  const counts: Counts = Object.create(null)
  for (const run of evidence) {
    for (const [path, byReason] of Object.entries(run.counts)) {
      const reasons = counts[path] ??= Object.create(null)
      for (const [reason, outcome] of Object.entries(byReason)) {
        const total = reasons[reason] ??= emptyCounts()
        for (const field of countFields) total[field] += outcome[field]
      }
    }
  }
  const summary = summarizePrefetchRuns(evidence.map(prefetchEvidence => ({ prefetchEvidence })))
  return { summary, counts }
}

function speculativeStarts(run: PrefetchRunEvidence) {
  return Object.values(run.counts).reduce((sum, byReason) => sum + (byReason.speculative?.started ?? 0), 0)
}

function transportOverlap(run: PrefetchRunEvidence): Check['status'] {
  let status: Check['status'] = 'PASS'
  for (const speculative of run.pages.filter(page => page.reason === 'speculative')) {
    for (const ordinary of run.pages.filter(page => page.reason !== 'speculative')) {
      const start = Math.max(speculative.started, ordinary.started)
      if (speculative.ended !== null && speculative.ended <= start ||
          ordinary.ended !== null && ordinary.ended <= start) continue
      if (speculative.ended !== null && ordinary.ended !== null) return 'FAIL'
      status = 'UNVERIFIABLE'
    }
  }
  return status
}

function observed(id: string, failingRuns: number[], evidence: string): Check {
  return {
    id, status: failingRuns.length ? 'FAIL' : 'PASS',
    detail: evidence + (failingRuns.length ? `; runs ${failingRuns.join(', ')}` : ''),
  }
}

export const unrecordedLoadChecks: readonly Check[] = [
  { id: 'zero-probes', status: 'UNVERIFIABLE', detail: 'Request reasons have no active-probe marker. Browser paths do not identify the purpose of a request.' },
  { id: 'zero-speculative-retries', status: 'UNVERIFIABLE', detail: 'Speculative starts are counted. The report drops request IDs and has no retry lineage.' },
  { id: 'zero-queued-work-after-cancel', status: 'UNVERIFIABLE', detail: 'The two-second cancel capture observes HTTP activity. It does not inspect pending timers, callbacks, queues, or later work.' },
]

function checkPaths(cell: Cell, before: readonly PrefetchRunEvidence[], after: readonly PrefetchRunEvidence[]): Check {
  const first = summarizeTraffic(before).counts
  const second = summarizeTraffic(after).counts
  const a = totalPaths(first)
  const b = totalPaths(second)
  const increases: string[] = []
  const speculativeIncreases: string[] = []
  for (const [path, outcome] of Object.entries(b)) {
    const baseline = a[path]?.started ?? 0
    // Cancellation has its own per-intent GET budget.
    const speculative = second[path].speculative?.started ?? 0
    const started = outcome.started - (cell.cancel ? speculative : 0)
    if (started <= baseline) continue
    const delta = `${path} +${started - baseline}`
    if (!cell.cancel && speculative > baseline) speculativeIncreases.push(delta)
    else increases.push(delta)
  }
  return {
    id: 'path-request-increase',
    status: speculativeIncreases.length ? 'FAIL' : increases.length ? 'UNVERIFIABLE' : 'PASS',
    detail: [speculativeIncreases.length && `Speculative starts alone exceed all before starts: ${speculativeIncreases.join(', ')}`,
      increases.length && `Observed increases without causal attribution: ${increases.join(', ')}`]
      .filter(Boolean).join('; ') || 'No increase in observed starts per method and normalized path, with the cancel allowance checked separately.',
  }
}

export function checkLoad(cell: Cell, before: readonly PrefetchRunEvidence[], after: readonly PrefetchRunEvidence[]): Check[] {
  const checks = [checkPaths(cell, before, after)]
  const runNumbers = (predicate: (run: PrefetchRunEvidence) => boolean) =>
    after.flatMap((run, i) => predicate(run) ? [i + 1] : [])
  checks.push(observed('disabled-gate-speculation', runNumbers(run =>
    (cell.control === 'unknown' || cell.control === 'hover' ||
      (run.qualified === 0 && (run.fast > 0 || run.unknown > 0))) && speculativeStarts(run) !== 0),
  'Zero tagged speculative starts on unknown and hover controls or on runs with only fast/unknown gate decisions.'))

  if (cell.cancel) {
    const outcomes = after.map((run): Check['status'] => {
      // Count the union of target first pages and tagged speculative GETs.
      const otherSpeculative = Math.max(0, speculativeStarts(run) - run.pages.filter(page => page.reason === 'speculative').length)
      const gets = run.firstPages + otherSpeculative
      if (gets === 0) return 'PASS'
      const disabled = run.fast > 0 || run.unknown > 0
      if (gets > 1 || cell.rtt === 0 || cell.control === 'unknown' || cell.control === 'hover' ||
          (disabled && run.qualified === 0)) return 'FAIL'
      return run.qualified > 0 && !disabled ? 'PASS' : 'UNVERIFIABLE'
    })
    const cancel = observed('cancel-extra-gets', outcomes.flatMap((status, index) => status === 'FAIL' ? [index + 1] : []),
      'Per cancel: zero observed target first-page or tagged speculative GET starts at 0 ms, on disabled/unknown gates or hover; at most one on enabled 80/250 ms.')
    if (outcomes.includes('UNVERIFIABLE')) {
      if (cancel.status === 'PASS') cancel.status = 'UNVERIFIABLE'
      cancel.detail += ' One GET was observed with missing or mixed gate decisions.'
    }
    checks.push(cancel)
    checks.push(observed('speculative-projection-order', runNumbers(run => run.hits > 0 || run.projectionMs !== null),
      'Zero observed speculative commits when the selection is cancelled.'))
    return checks
  }

  const sumFirstPages = (runs: readonly PrefetchRunEvidence[]) => runs.reduce((sum, run) => sum + run.firstPages, 0)
  const first = sumFirstPages(before)
  const second = sumFirstPages(after)
  checks.push({
    id: 'added-selection-first-pages', status: second <= first ? 'PASS' : 'FAIL',
    detail: `All target first-page starts, including aborts and recovery: before ${first}, after ${second}.`,
  })
  const overlaps = after.map(transportOverlap)
  const runsWithOverlapStatus = (status: Check['status']) =>
    overlaps.flatMap((outcome, index) => outcome === status ? [index + 1] : []).join(', ') || 'none'
  checks.push({
    id: 'bootstrap-transport-overlap',
    status: overlaps.includes('FAIL') ? 'FAIL' : overlaps.includes('UNVERIFIABLE') ? 'UNVERIFIABLE' : 'PASS',
    detail: `Target first-page speculative versus ordinary browser intervals. Overlaps: ${runsWithOverlapStatus('FAIL')}. Unknown ends: ${runsWithOverlapStatus('UNVERIFIABLE')}.`,
  })
  const projectionFailures = runNumbers(run => run.hits > 1 ||
    run.projectionMs !== null && (run.projectionMs < 0 || run.subscribedMs !== null && run.projectionMs < run.subscribedMs))
  const projection = observed('speculative-projection-order', projectionFailures, 'Observed speculative commits occur once per hit and after selection and subscription confirmation.')
  if (!projectionFailures.length && after.some(run => run.hits > 0 && (run.projectionMs === null || run.subscribedMs === null))) {
    projection.status = 'UNVERIFIABLE'
    projection.detail = 'A speculative commit has no projection or subscription confirmation timestamp.'
  }
  checks.push(projection)
  return checks
}
