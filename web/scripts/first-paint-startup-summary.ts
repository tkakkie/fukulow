import { summarizeWasmInit } from './first-paint-startup-init.ts'
import type { ScheduleResult } from './first-paint-startup-schedule.ts'
import { FORMAL_ROUNDS } from './first-paint-startup-schedule.ts'
import { STARTUP_REHEARSAL_LABEL, startupCellId, startupCells, timelineFault } from './first-paint-startup-plan.ts'
import { compareStartupUpstreamMs, countStartupReads, startupReadCountsPass, sumStartupUpstreamMs } from './first-paint-startup-criteria.ts'
import { SCORED_NAVIGATIONS } from './first-paint-startup-cells.ts'
import type { ScreenState } from './first-paint-startup-screen.ts'
import { STARTUP_PATH_TAKEN } from './first-paint-startup-path.ts'
import { nearestRank } from './measure-stats.ts'
import { cappedStartupTimes } from './first-paint-startup-stats.ts'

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

export function summarizeStartupMatrix(result: ScheduleResult, rehearsal: boolean) {
  const target = (rehearsal ? 1 : FORMAL_ROUNDS) * SCORED_NAVIGATIONS
  return startupCells.map((cell) => {
    const id = startupCellId(cell)
    const { runs, failures } = result[id]
    const b = result[startupCellId({ ...cell, arm: 'B', condition: 'F0' })]
    const f0 = result[startupCellId({ ...cell, arm: 'A′', condition: 'F0' })]
    const a = result[startupCellId({ ...cell, arm: 'A', condition: 'F0' })]
    const reached = runs.filter((run) => run.reachedTimeline)
    const fastFailure = cell.condition.startsWith('E')
    const slowStartup = cell.condition.startsWith('D') || cell.condition === 'T1'
    const scored = cell.arm === 'A′' && !timelineFault(cell.condition)
    const c6 = cell.condition === 'F0' || cell.condition === 'D1'
    const readCounts = (cell.arm !== 'B' && !fastFailure && !timelineFault(cell.condition)) ?
      runs.map((run) => run.observation ? countStartupReads(run.observation, cell.arm) : null) : null
    const upstream = (navigations: Navigation[], arm: 'A' | 'A′') => navigations.map((run) => run.observation
      ? sumStartupUpstreamMs(run.proxyRequests, run.timeOrigin, run.observation, arm) : null)
    const proxyUpstreamMs = cell.arm === 'A′' && cell.condition === 'F0'
      ? compareStartupUpstreamMs(upstream(runs, 'A′'), upstream(a.runs, 'A'), target) : null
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
      ...cell, id, validNavigations: runs.length, reachedNavigations: reached.length,
      status: rehearsal ? STARTUP_REHEARSAL_LABEL : complete ? 'EVALUATED' : 'NOT EVALUATED',
      shortfall: complete ? null : failures, comparisonReason: scored ? comparisonReason : null,
      wasmInitMs: summarizeWasmInit(runs.map((run) => run.wasmInitMs)),
      criteria: rehearsal ? {} : criteria,
      ...(rehearsal ? { rehearsalChecks: criteria } : {}),
      timelineVisibleMs: timeline, fcpMs: fcp, readCounts, proxyUpstreamMs,
      listVisibleMs: percentiles(runs.map((run) => run.observation?.listVisibleMs ?? null)),
      socketReadyMs: percentiles(runs.map((run) => run.observation?.socketReadyMs ?? null)),
      againstB: cell.arm === 'A′' ? {
        reachedNavigations: timelineB.observed, neverReachedNavigations: timelineB.censoredCount,
        timeline: compareCapped(timeline, timelineB), fcp: compareCapped(fcp, fcpB),
      } : null,
      againstF0: cell.arm === 'A′' && cell.condition !== 'F0' ? againstF0 : null,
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

export function summarizeStartupCriteria(cells: ReturnType<typeof summarizeStartupMatrix>, rehearsal: boolean) {
  const totals: Record<string, Record<Verdict, number>> = {}
  for (const cell of cells) for (const [id, verdict] of Object.entries(rehearsal ? cell.rehearsalChecks ?? {} : cell.criteria)) {
    totals[id] ??= { MET: 0, 'NOT MET': 0, 'NOT EVALUATED': 0 }
    totals[id][verdict]++
  }
  return totals
}
