import { summarizeWasmInit } from './first-paint-startup-init.ts'
import type { ScheduleResult } from './first-paint-startup-schedule.ts'
import { FORMAL_ROUNDS } from './first-paint-startup-schedule.ts'
import { faultLabel, isStagedArm, STARTUP_DIAGNOSTIC_LABEL, STARTUP_REHEARSAL_LABEL, STARTUP_STAGED_ARMS,
  startupCellId, startupCells, timelineFault } from './first-paint-startup-plan.ts'
import { compareStartupUpstreamMs, countStartupReads, countTimelineStarts, startupReadCountsPass, sumStartupUpstreamMs } from './first-paint-startup-criteria.ts'
import { SCORED_NAVIGATIONS } from './first-paint-startup-cells.ts'
import type { ScreenState } from './first-paint-startup-screen.ts'
import { STARTUP_PATH_TAKEN } from './first-paint-startup-path.ts'
import { summarizeMetrics, summarizeStartupDiagnostics } from './first-paint-startup-diagnostics.ts'
import { nearestRank } from './measure-stats.ts'
import { cappedStartupTimes } from './first-paint-startup-stats.ts'
import { summarizeStartupRequestTraces } from './first-paint-startup-request-summary.ts'

type Navigation = ScheduleResult[string]['runs'][number]
type Verdict = 'MET' | 'NOT MET' | 'NOT EVALUATED'
const states: ScreenState[] = ['blank', 'loading', 'channel-list', 'timeline', 'error', 'signed-out']
const verdict = (met: boolean): Verdict => met ? 'MET' : 'NOT MET'

function percentiles(values: Array<number | null>) {
  const observed = values.filter((value): value is number => value !== null)
  return {
    observed: observed.length,
    p50: observed.length ? nearestRank(observed, 50) : null,
    p95: observed.length ? nearestRank(observed, 95) : null,
  }
}

function compare(
  a: ReturnType<typeof percentiles>,
  reference: ReturnType<typeof percentiles>,
) {
  function compareAt(key: 'p50' | 'p95') {
    const value = a[key]
    const base = reference[key]
    return {
      value, reference: base,
      ratio: value === null || base === null || base === 0 ? null : value / base,
      differenceMs: value === null || base === null ? null : value - base,
    }
  }
  return { p50: compareAt('p50'), p95: compareAt('p95') }
}

function duration(run: Navigation, state: ScreenState) {
  return run.screenStates.filter((screen) => screen.state === state).reduce((sum, screen) => sum + screen.durationMs, 0)
}

function firstDisplay(runs: Navigation[]) {
  return cappedStartupTimes(runs.map((run) => run.timelineVisibleMs))
}

function firstPaint(runs: Navigation[]) {
  return cappedStartupTimes(runs.map((run) => run.fcpMs))
}

function compareCapped(a: ReturnType<typeof cappedStartupTimes>, reference: ReturnType<typeof cappedStartupTimes>) {
  const comparison = compare(a, reference)
  for (const key of ['p50', 'p95'] as const) {
    Object.assign(comparison[key], {
      censoredCount: a.censoredCount, referenceCensoredCount: reference.censoredCount,
      lowerBound: a.lowerBound[key], referenceLowerBound: reference.lowerBound[key],
    })
  }
  return comparison
}

function screenPasses(run: Navigation) {
  return !run.screenStates.some(({ state, startMs, durationMs }) =>
    state === 'error' || state === 'signed-out' ||
    (state === 'blank' && run.fcpMs !== null && startMs + durationMs - Math.max(startMs, run.fcpMs) > 500))
}

function timingPasses(actual: number | null, baseline: number | null) {
  return actual !== null && baseline !== null && actual <= baseline * 1.10
}

export function summarizeStartupMatrix(result: ScheduleResult, rehearsal: boolean, planned = startupCells, requestTracing = false) {
  const target = (rehearsal ? 1 : FORMAL_ROUNDS) * SCORED_NAVIGATIONS
  return planned.map((cell) => {
    const id = startupCellId(cell)
    const { runs, failures } = result[id]
    const b = result[startupCellId({ ...cell, arm: 'B', condition: 'F0', faultMode: 'first-only' })]
    const f0 = result[startupCellId({ ...cell, arm: isStagedArm(cell.arm) ? cell.arm : 'A′', condition: 'F0', faultMode: 'first-only' })]
    const a = result[startupCellId({ ...cell, arm: 'A', condition: 'F0', faultMode: 'first-only' })]
    const reached = runs.filter((run) => run.reachedTimeline)
    const fastFailure = cell.condition.startsWith('E')
    const slowStartup = cell.condition.startsWith('D') || cell.condition === 'T1'
    const scored = isStagedArm(cell.arm) && cell.faultMode === 'first-only' && !timelineFault(cell.condition)
    const c6 = cell.condition === 'F0' || cell.condition === 'D1'
    const readCounts = (cell.arm !== 'B' && !fastFailure && !timelineFault(cell.condition)) ?
      runs.map((run) => run.observation ? countStartupReads(run.observation, cell.arm) : null) : null
    const timelineStarts = runs.map((run) => run.observation ? countTimelineStarts(run.observation) : null)
    const zeroAddedReads = isStagedArm(cell.arm) && c6
      ? runs.length === target && timelineStarts.every((starts) => starts !== null)
        ? verdict(timelineStarts.every((starts) => starts.initialTimelineStarts === 1 &&
          starts.graceTimelineStarts === 0 && starts.generationTimelineStarts === 0 && starts.ordinaryTimelineStarts === 0))
        : 'NOT EVALUATED'
      : null
    const upstream = (navigations: Navigation[], arm: 'A' | 'A′' | 'A″') => navigations.map((run) => run.observation
      ? sumStartupUpstreamMs(run.proxyRequests, run.timeOrigin, run.observation, arm) : null)
    const proxyUpstreamMs = scored && isStagedArm(cell.arm) && cell.condition === 'F0'
      ? compareStartupUpstreamMs(upstream(runs, cell.arm), upstream(a.runs, 'A'), target) : null
    const timeline = firstDisplay(runs)
    const fcp = firstPaint(runs)
    const timelineB = firstDisplay(b.runs)
    const fcpB = firstPaint(b.runs)
    const complete = runs.length === target
    const comparisonReason = b.runs.length !== target ? `B shortfall: ${b.failures.join('; ')}` : null
    const criteria: Record<string, Verdict> = {}
    if (scored) {
      criteria.C1 = complete ? verdict(reached.length === target) : 'NOT EVALUATED'
      criteria.C4 = complete ? verdict(reached.every(screenPasses)) : 'NOT EVALUATED'
      const p50 = timingPasses(timeline.p50, timelineB.p50)
      criteria[fastFailure ? 'C2' : slowStartup ? 'C3' : 'C5'] = !complete || comparisonReason !== null
        ? 'NOT EVALUATED' : verdict(p50 && (!fastFailure || timingPasses(timeline.p95, timelineB.p95)))
    }
    if (scored && c6) criteria.C6 = complete && readCounts?.every((counts) => counts !== null)
      ? verdict(readCounts.every(startupReadCountsPass)) : 'NOT EVALUATED'
    if (proxyUpstreamMs) criteria.C7 = proxyUpstreamMs.verdict
    const stateDurationsMs = Object.fromEntries(states.map((state) => [state, percentiles(runs.map((run) => duration(run, state)))]))
    function compareDuration(state: 'loading' | 'blank') {
      const fault = stateDurationsMs[state]
      const control = percentiles(f0.runs.map((run) => duration(run, state)))
      const comparison = compare(fault, control)
      function at(key: 'p50' | 'p95') {
        const { ratio, ...times } = comparison[key]
        return ratio === null ? times : { ...times, ratio }
      }
      return { fault, f0: control, p50: at('p50'), p95: at('p95') }
    }
    const againstF0 = !rehearsal && !complete
      ? { status: 'NOT EVALUATED', reason: 'Fault cell shortfall' }
      : f0.runs.length !== target
        ? { status: 'NOT EVALUATED', reason: `F0 shortfall: ${f0.failures.join('; ')}` }
        : {
            status: rehearsal ? STARTUP_REHEARSAL_LABEL : 'EVALUATED',
            timeline: compareCapped(timeline, firstDisplay(f0.runs)),
            fcp: compareCapped(fcp, firstPaint(f0.runs)),
            loadingMs: compareDuration('loading'), blankMs: compareDuration('blank'),
          }
    return {
      ...cell, id, faultLabel: faultLabel(cell.faultMode, timelineFault(cell.condition)), validNavigations: runs.length, reachedNavigations: reached.length,
      status: rehearsal ? STARTUP_REHEARSAL_LABEL : !complete ? 'NOT EVALUATED'
        : (faultLabel(cell.faultMode, timelineFault(cell.condition)) ?? 'EVALUATED'),
      shortfall: complete ? null : failures, comparisonReason: scored ? comparisonReason : null,
      wasmInitMs: summarizeWasmInit(runs.map((run) => run.wasmInitMs)),
      criteria: rehearsal ? {} : criteria,
      ...(rehearsal ? { rehearsalChecks: criteria } : {}),
      timelineVisibleMs: timeline, fcpMs: fcp, readCounts, timelineStarts, zeroAddedReads, proxyUpstreamMs,
      ...(requestTracing ? { requestTraces: summarizeStartupRequestTraces(cell, runs) } : {}),
      diagnostics: summarizeStartupDiagnostics(runs),
      listVisibleMs: percentiles(runs.map((run) => run.observation?.listVisibleMs ?? null)),
      socketReadyMs: percentiles(runs.map((run) => run.observation?.socketReadyMs ?? null)),
      againstB: isStagedArm(cell.arm) ? {
        reachedNavigations: timelineB.observed, neverReachedNavigations: timelineB.censoredCount,
        timeline: compareCapped(timeline, timelineB), fcp: compareCapped(fcp, fcpB),
      } : null,
      againstF0: isStagedArm(cell.arm) && cell.condition !== 'F0'
        ? { ...againstF0, ...(faultLabel(cell.faultMode, timelineFault(cell.condition)) ? { label: STARTUP_DIAGNOSTIC_LABEL } : {}) } : null,
      stateDurationsMs,
      delayEndToTimelineMs: percentiles(runs.map((run) => run.delayEndToTimelineMs)),
      requests: percentiles(runs.map((run) => run.requestCountBeforeTimelineOrCap)),
      proxyRequests: percentiles(runs.map((run) => run.proxyRequests.length)),
      apiRequests: percentiles(runs.map((run) => run.apiRequestCountBeforeTimelineOrCap)),
      fallbackReads: percentiles(runs.map((run) => run.fallbackReads)),
      navigationsWithoutFallbackReads: runs.filter((run) => run.fallbackReads === 0).length,
      screenshotFailures: runs.flatMap((run) => run.screenshots).filter(({ file }) => file === null).length,
      individualReadHttpFailures: runs.flatMap((run) => run.requests).filter((read) =>
        read.read !== 'startup' && read.status !== null && read.status >= 400).length,
      d4ByPath: cell.condition === 'D4' ? Object.fromEntries(STARTUP_PATH_TAKEN.map((path) => {
        const selected = runs.filter((run) => (run.startupPath ?? run.startupRequests[0]?.path) === path)
        const requests = selected.flatMap((run) => run.startupRequests.slice(0, 1))
        return [path, {
          navigations: selected.length, reached: selected.filter((run) => run.reachedTimeline).length,
          timelineVisibleMs: firstDisplay(selected),
          upstreamMs: percentiles(requests.map((request) => request.upstreamMs)),
          upstreamPlusInjectedDelayMs: percentiles(requests.map((request) =>
            request.upstreamMs === null ? null : request.upstreamMs + request.injectedDelayMs)),
          receivedMs: percentiles(requests.map((request) => request.receivedMs)),
          abortedMs: percentiles(requests.map((request) => request.abortedMs)),
        }]
      })) : null,
    }
  })
}

type StartupSummary = ReturnType<typeof summarizeStartupMatrix>[number]

export function summarizeStartupCriteria(cells: StartupSummary[], rehearsal: boolean) {
  return Object.fromEntries(STARTUP_STAGED_ARMS.map((arm) => {
    const totals: Record<string, Record<Verdict, number>> = {}
    for (const cell of cells) {
      if (cell.arm !== arm || cell.faultMode !== 'first-only') continue
      for (const [id, verdict] of Object.entries(rehearsal ? cell.rehearsalChecks ?? {} : cell.criteria)) {
        totals[id] ??= { MET: 0, 'NOT MET': 0, 'NOT EVALUATED': 0 }
        totals[id][verdict]++
      }
    }
    return [arm, totals]
  }))
}

export function renderStartupSummary(cells: StartupSummary[], rehearsal: boolean) {
  const lines = [`# Startup matrix${rehearsal ? ` — ${STARTUP_REHEARSAL_LABEL}` : ''}`, '']
  const traced = cells.some((cell) => cell.requestTraces)
  lines.push('Times are navigation-relative milliseconds. Transfer bytes count body bytes at the proxy on each leg.',
    'Upstream dispatch is when the proxy creates its HTTP request.',
    'A11 timing covers the post-Ready Channel-list reconcile. A lower-bound readiness time produces an estimate of the margin.',
    traced ? 'Request records in summary.json cover traffic observed by the capture proxy, with socket setup timings on its upstream leg.' :
      'The proxy has no server work or browser-received body byte measurement.', '')
  for (const [arm, totals] of Object.entries(summarizeStartupCriteria(cells, rehearsal))) {
    lines.push(`## ${arm} C1–C7`, '', ...Object.entries(totals).map(([id, counts]) =>
      `- ${id} ${Object.entries(counts).map(([verdict, count]) => `${verdict} ${count}`).join(', ')}`), '')
  }
  for (const mode of ['first-only', 'all-matching-T'] as const) {
    const matching = cells.filter(({ faultMode }) => faultMode === mode)
    if (!matching.length) continue
    lines.push(`## ${mode}${mode === 'all-matching-T' ? ' — DIAGNOSTIC' : ''}`, '')
    for (const cell of matching) {
      lines.push(`### ${cell.id}${cell.faultLabel ? ` — ${cell.faultLabel}` : ''}`, '',
        `- Valid navigations ${cell.validNavigations}, reached ${cell.reachedNavigations}`,
        `- Visible p50 ${capped(cell.timelineVisibleMs, 'p50')}, p95 ${capped(cell.timelineVisibleMs, 'p95')}`,
        `- List ${timing(cell.listVisibleMs)}, Ready ${timing(cell.socketReadyMs)}`,
        `- Timeline start counts ${timelineStarts(cell.timelineStarts)}`,
        `- A11 start ${show(cell.diagnostics.a11StartMs)}, end ${show(cell.diagnostics.a11EndMs)}, duration ${show(cell.diagnostics.a11DurationMs)}`,
        `- Browser L/T overlap ${show(cell.diagnostics.listTimelineOverlapMs)}, T/T overlap ${show(cell.diagnostics.timelineOverlapMs)}`,
        `- Browser A11/original T overlap ${show(cell.diagnostics.a11OriginalTimelineOverlapMs)}, A11/second T overlap ${show(cell.diagnostics.a11SecondTimelineOverlapMs)}`,
        `- Proxy upstream T/T overlap ${show(cell.diagnostics.proxyUpstreamTimelineOverlapMs)}`,
        `- Original margin basis ${cell.diagnostics.transportMargins.source}. Headers ${show(cell.diagnostics.transportMargins.headersMs)}, body ${show(cell.diagnostics.transportMargins.bodyMs)}`,
        ...Object.entries(cell.diagnostics.readinessMarginsBySource).map(([source, margins]) =>
          `- Readiness basis ${source}. Gate ${show(margins.gateMs)}, headers ${show(margins.headersMs)}, body ${show(margins.bodyMs)}`),
        ...Object.entries(cell.diagnostics.transfers).filter(([, row]) => row.streams > 0).map(([kind, row]) =>
          `- ${kind} (${row.streams} streams). Upstream dispatch ${show(row.upstreamDispatchMs)}, completion ${show(row.upstreamCompletionMs)}, body bytes ${show(row.upstreamBodyBytes)}. Downstream body bytes ${show(row.downstreamBodyBytes)}. Browser abort signal ${show(row.browserAbortSignalMs)}, browser failure ${show(row.browserFailureMs)}, proxy cancellation ${show(row.proxyCancellationMs)}, teardown ${show(row.proxyTeardownMs)}`),
        traced ? '- Server CPU and browser-received body bytes not-measured.' :
          '- Server work not-measured. Browser-received body bytes not-measured.',
        ...(cell.zeroAddedReads ? [`- Zero added Timeline reads ${cell.zeroAddedReads}`] : []),
        ...Object.entries(rehearsal ? cell.rehearsalChecks ?? {} : cell.criteria).map(([id, result]) => `- ${id} ${result}`),
        ...requestTraceLines(cell.requestTraces), '')
    }
  }
  return lines.join('\n')
}

function requestTraceLines(traces: StartupSummary['requestTraces']) {
  if (!traces) return []
  const { upstream, c7, endpoints } = traces
  const totals = (row: typeof upstream) =>
    `sum ${timing(row.sumMs)}, union ${timing(row.unionMs)}, overlap ${timing(row.overlapMs)}`
  return [
    `- Completed upstream intervals per navigation (ms). ${totals(upstream)}.`,
    ...(c7 ? [`- C7 request intervals per navigation (ms). ${totals(c7)} (sum n=${c7.sumMs.observed}, union n=${c7.unionMs.observed}). ` +
      `Dispatch to headers ${timing(c7.dispatchToHeadersMs)}, headers to upstream end ${timing(c7.headersToEndMs)}.`] : []),
    ...Object.entries(c7?.endpoints ?? endpoints).map(([path, row]) =>
      `- ${path} (${row.requests} requests). Body bytes upstream/downstream ${row.upstreamBodyBytes.total ?? 'unavailable'}/${row.downstreamBodyBytes.total ?? 'unavailable'}. ` +
      `Dispatch to headers ${timing(row.phasesMs.dispatchToHeaders)}, headers to upstream end ${timing(row.phasesMs.headersToEnd)}, app handler ${timing(row.appHandlerMs)}.`),
  ]
}

function timelineStarts(values: StartupSummary['timelineStarts']) {
  const measured = values.filter((row) => row !== null)
  if (!measured.length) return 'not-measured'
  const total = (key: keyof typeof measured[number]) => measured.reduce((sum, row) => sum + row[key], 0)
  return `T ${total('initialTimelineStarts')}, grace T ${total('graceTimelineStarts')}, generation T ${total('generationTimelineStarts')}, ` +
    `ordinary ${total('ordinaryTimelineStarts')}, untagged ordinary ${total('untaggedOrdinaryTimelineStarts')} over ${measured.length} navigations`
}

function show(stats: ReturnType<typeof summarizeMetrics>) {
  const parts = Object.entries(stats).map(([basis, row]) =>
    basis === 'not-measured' ? `${basis} (n=${row.count})` :
      `${basis} p50 ${row.p50?.toFixed(2)}, p95 ${row.p95?.toFixed(2)} (n=${row.count})`)
  return parts.join(', ') || 'not-measured'
}

function timing(value: Pick<ReturnType<typeof percentiles>, 'p50' | 'p95'>) {
  return value.p50 === null ? 'not-measured' : `p50 ${value.p50.toFixed(2)}, p95 ${value.p95?.toFixed(2)}`
}

function capped(value: ReturnType<typeof cappedStartupTimes>, rank: 'p50' | 'p95') {
  return value[rank] === null ? 'not-measured' : `${value[rank].toFixed(2)}${value.lowerBound[rank] ? ' lower-bound' : ''}`
}
