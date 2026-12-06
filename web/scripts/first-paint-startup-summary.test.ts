import { expect, it } from 'vitest'
import { startupCells, startupCellId, type ScheduleResult } from './first-paint-startup-schedule.ts'
import { renderStartupSummary, summarizeStartupMatrix } from './first-paint-startup-summary.ts'

import { CHANNEL_READ_MARK, STARTUP_SOCKET_READY, startupObservation } from './first-paint-startup-observation.ts'
import { TIMELINE_GRACE_ARMED, type TimelineTag } from './first-paint-startup-timeline-evidence.ts'

function run(timeline: number | null, fields: Record<string, unknown> = {}) {
  return {
    wasmInitMs: null, timelineVisibleMs: timeline, reachedTimeline: timeline !== null, fcpMs: 50, screenStates: [],
    delayEndToTimelineMs: null, requestCountBeforeTimelineOrCap: 5, apiRequestCountBeforeTimelineOrCap: 3,
    requests: [], proxyRequests: [], startupRequests: [], screenshots: [], fallbackReads: 0, ...fields,
  } as unknown as ScheduleResult[string]['runs'][number]
}

const reference = Array.from({ length: 15 }, () => run(100))
function matrix() {
  return Object.fromEntries(startupCells.map((cell) => [startupCellId(cell), { runs: reference, failures: [], reports: [] }])) as ScheduleResult
}

it('uses exact C1–C5 thresholds and adds never-reached fast/slow navigations at the cap', () => {
  const result = matrix()
  result['A′-E1-root-unthrottled'].runs = [...reference.slice(0, 14), run(null)]
  result['A′-D1-root-unthrottled'].runs = [...reference.slice(0, 7), ...reference.slice(0, 8).map(() => run(null))]
  result['A′-F0-root-unthrottled'].runs = reference.map(() => run(110, { wasmInitMs: 6, screenStates: [
    { state: 'blank', startMs: 25, durationMs: 525 },
  ] }))
  result['A′-D2-root-unthrottled'].runs = reference.map(() => run(111, { screenStates: [
    { state: 'blank', startMs: 25, durationMs: 526 },
  ] }))
  const summaries = Object.fromEntries(summarizeStartupMatrix(result, false).map((cell) => [cell.id, cell]))
  expect(summaries['A′-E1-root-unthrottled']).toMatchObject({
    criteria: { C1: 'NOT MET', C2: 'NOT MET', C4: 'MET' },
    timelineVisibleMs: { p50: 100, p95: 20_000 },
    navigationsWithoutFallbackReads: 15,
  })
  expect(summaries['A′-D1-root-unthrottled']).toMatchObject({ criteria: { C3: 'NOT MET' }, timelineVisibleMs: { p50: 20_000 } })
  expect(summaries['A′-D2-root-unthrottled'].criteria).toEqual({ C1: 'MET', C4: 'NOT MET', C3: 'NOT MET' })
  expect(summaries['A′-F0-root-unthrottled']).toMatchObject({
    criteria: { C1: 'MET', C4: 'MET', C5: 'MET', C6: 'NOT EVALUATED', C7: 'NOT EVALUATED' },
    wasmInitMs: { observed: 15, p50: 6, p95: 6 },
  })
  expect(summaries['A′-E2-root-unthrottled'].criteria).toEqual({ C1: 'MET', C4: 'MET', C2: 'MET' })
  expect(summaries['A′-E1-root-unthrottled'].againstF0).toMatchObject({
    timeline: { p50: { ratio: 100 / 110, differenceMs: -10 }, p95: { ratio: 20_000 / 110, differenceMs: 19_890 } },
    fcp: { p95: { ratio: 1, differenceMs: 0 } }, blankMs: { f0: { p50: 525 } },
  })
})

it('splits D4 by observed path and limits NOT EVALUATED to harness shortfalls', () => {
  const result = matrix()
  result['A′-D4-root-unthrottled'].runs = [
    ...reference.slice(0, 14).map(() => run(110, { startupRequests: [{ path: 'startup', upstreamMs: 10, injectedDelayMs: 9_000, receivedMs: 9_020, abortedMs: null }] })),
    run(null, { startupRequests: [{ path: 'fallback-after-deadline', upstreamMs: 1_200, injectedDelayMs: 9_000, receivedMs: null, abortedMs: 10_200 }] }),
  ]
  result['A′-D1-root-unthrottled'] = { runs: reference.slice(0, 10), reports: [], failures: ['proxy error'] }
  const [d1, d4] = ['A′-D1-root-unthrottled', 'A′-D4-root-unthrottled']
    .map((id) => summarizeStartupMatrix(result, false).find((cell) => cell.id === id))
  expect(d1).toMatchObject({ status: 'NOT EVALUATED', shortfall: ['proxy error'], criteria: { C1: 'NOT EVALUATED' } })
  expect(d4).toMatchObject({
    criteria: { C1: 'NOT MET', C3: 'MET', C4: 'MET' },
    d4ByPath: {
      startup: { navigations: 14, receivedMs: { p50: 9_020 } },
      'fallback-after-deadline': { navigations: 1, upstreamPlusInjectedDelayMs: { p50: 10_200 } },
      'fallback-after-error': { navigations: 0 },
    },
  })
  expect(summarizeStartupMatrix(result, true).every(({ criteria }) => Object.keys(criteria).length === 0)).toBe(true)
})


it('checks error and sign-in states only for navigations that reach the Timeline', () => {
  const result = matrix()
  for (const [condition, state] of [['E1', 'error'], ['E2', 'signed-out']] as const) {
    result[`A′-${condition}-root-unthrottled`].runs = [run(100, { screenStates: [{ state, startMs: 80, durationMs: 1 }] }), ...reference.slice(1)]
  }
  result['A′-E3-root-unthrottled'].runs = [run(null, { screenStates: [{ state: 'error', startMs: 80, durationMs: 10_000 }] }), ...reference.slice(1)]
  const summaries = Object.fromEntries(summarizeStartupMatrix(result, false).map((cell) => [cell.id, cell.criteria]))
  expect(summaries['A′-E1-root-unthrottled'].C4).toBe('NOT MET')
  expect(summaries['A′-E2-root-unthrottled'].C4).toBe('NOT MET')
  expect(summaries['A′-E3-root-unthrottled'].C4).toBe('MET')
})

it('scores pending Startup caps in C2, C3, C5, B and fault-vs-F0 with censoring counts', () => {
  const result = matrix()
  const capped = run(null, { fcpMs: null, startupPath: 'startup-pending-at-cap' })
  for (const condition of ['E1', 'T1', 'F0']) {
    result[`A′-${condition}-root-unthrottled`].runs =
      [...reference.slice(0, condition === 'E1' ? 14 : 7), ...Array(condition === 'E1' ? 1 : 8).fill(capped)]
  }
  result['B-F0-root-unthrottled'].runs = [...reference.slice(0, 14), capped]
  const summaries = Object.fromEntries(summarizeStartupMatrix(result, false).map((cell) => [cell.id, cell]))
  const e1 = summaries['A′-E1-root-unthrottled']
  expect(e1).toMatchObject({ status: 'EVALUATED', criteria: { C1: 'NOT MET' },
    againstB: { reachedNavigations: 14, neverReachedNavigations: 1 } })
  expect(e1.againstF0).toMatchObject({ status: 'EVALUATED', timeline: { p95: {
    value: 20_000, reference: 20_000, ratio: 1, differenceMs: 0, censoredCount: 1, referenceCensoredCount: 8,
    lowerBound: true, referenceLowerBound: true,
  } } })
  const t1 = summaries['A′-T1-root-unthrottled']
  expect(t1).toMatchObject({ status: 'EVALUATED', criteria: { C1: 'NOT MET', C3: 'NOT MET' },
    timelineVisibleMs: { p50: 20_000, censoredCount: 8, lowerBound: { p50: true } },
    fcpMs: { p50: 20_000, censoredCount: 8, lowerBound: { p50: true } } })
  expect(summaries['A′-F0-root-unthrottled']).toMatchObject({ status: 'EVALUATED', criteria: { C5: 'NOT MET' },
    timelineVisibleMs: { p50: 20_000, censoredCount: 8 } })
  expect(summaries['B-F0-root-unthrottled']).toMatchObject({ reachedNavigations: 14,
    timelineVisibleMs: { p50: 100, p95: 20_000, censoredCount: 1, lowerBound: { p50: false, p95: true } } })
})

it('propagates F0 shortfall only to fault-vs-F0 and records duration differences at zero baseline', () => {
  const result = matrix()
  const id = 'A′-E1-root-unthrottled'
  result[id].runs = reference.map(() => run(100, {
    screenStates: [{ state: 'loading', startMs: 0, durationMs: 42 }, { state: 'blank', startMs: 42, durationMs: 12 }],
  }))
  const e1 = () => summarizeStartupMatrix(result, false).find((cell) => cell.id === id)
  expect(e1()?.againstF0).toMatchObject({
    loadingMs: { p50: { value: 42, reference: 0, differenceMs: 42 } },
    blankMs: { p95: { value: 12, reference: 0, differenceMs: 12 } },
  })
  expect(e1()?.againstF0).not.toHaveProperty('loadingMs.p50.ratio')
  expect(e1()?.againstF0).not.toHaveProperty('blankMs.p95.ratio')
  result['A′-F0-root-unthrottled'] = { ...result['A′-F0-root-unthrottled'], runs: reference.slice(0, 10), failures: ['make-up'] }
  expect(e1()).toMatchObject({ status: 'EVALUATED', criteria: { C2: 'MET' },
    againstF0: { status: 'NOT EVALUATED', reason: 'F0 shortfall: make-up' } })
  expect(e1()?.againstF0).not.toHaveProperty('timeline')
})

it('requires every C6 navigation to pass and reports the same counts in unjudged slow cells', () => {
  const result = matrix()
  const emptyObservation = { cutoffMs: 100, listVisibleMs: null, socketReadyMs: null, reconcileEndMs: null,
    marks: [], requests: [] }
  const fallback = { path: '/api/v1/orgs/a/channels', startMs: 40, headersMs: 50, endMs: 51,
    readId: 'ch-1', abortedMs: null, reasons: ['startup-fallback'], postReadyReconcile: false }
  const records = [...reference.slice(0, 14).map(() => run(100, { observation: emptyObservation })),
    run(100, { observation: { ...emptyObservation, requests: [fallback] } })]
  for (const condition of ['D1', 'D2', 'D3', 'D4', 'T1', 'D2-T']) result[`A′-${condition}-root-unthrottled${condition === 'D2-T' ? '-first-only' : ''}`].runs = records
  const cells = summarizeStartupMatrix(result, false)
  expect(cells.find(({ id }) => id === 'A′-D1-root-unthrottled')).toMatchObject({ criteria: { C6: 'NOT MET' } })
  for (const condition of ['D2', 'D3', 'D4', 'T1']) {
    const cell = cells.find(({ id }) => id === `A′-${condition}-root-unthrottled`)
    expect(cell?.criteria).not.toHaveProperty('C6')
    expect(cell?.readCounts?.at(-1)).toMatchObject({ channelsFallback: 1 })
  }
  expect(cells.find(({ id }) => id === 'A′-D2-T-root-unthrottled-first-only')?.criteria).toEqual({})
})

it('keeps A″ C6 independent of zero-added-read evidence and isolates both T fault modes', () => {
  const result = matrix()
  const t = '/api/v1/orgs/a/initial-timeline'
  const observed = (path: string, timeline?: TimelineTag) => ({
    path, headersMs: 40, endMs: 60, startMs: 20, abortedMs: null, readId: null, timeline,
  })
  const initial = { requestId: 'tl-1', endpoint: 'initial-timeline', reason: 'initial', attempt: 1 } as const
  const grace = { requestId: 'tl-2', endpoint: 'initial-timeline', reason: 'headers-grace', attempt: 2 } as const
  const healthy = startupObservation('A″', 12_100, [], [observed(t, initial)])
  const ordinary = startupObservation('A″', 12_100, [], [observed(t, initial), observed('/api/v1/orgs/a/channels/b/timeline')])
  const raced = startupObservation('A″', 12_100, [], [observed(t, initial), observed(t + '?history_generation=1', grace)])
  result['A″-F0-root-unthrottled'].runs = reference.map(() => run(100, { observation: healthy }))
  result['A″-D1-root-unthrottled'].runs = reference.map(() => run(100, { observation: ordinary }))
  for (const mode of ['first-only', 'all-matching-T']) {
    result[`A″-D2-T-root-unthrottled-${mode}`].runs = reference.map(() => run(100, { observation: raced }))
  }
  const cells = Object.fromEntries(summarizeStartupMatrix(result, false).map((cell) => [cell.id, cell]))
  expect(cells['A″-F0-root-unthrottled']).toMatchObject({ criteria: { C6: 'MET' }, zeroAddedReads: 'MET' })
  expect(cells['A″-D1-root-unthrottled']).toMatchObject({ criteria: { C6: 'MET' }, zeroAddedReads: 'NOT MET' })
  for (const mode of ['first-only', 'all-matching-T']) {
    expect(cells[`A″-D2-T-root-unthrottled-${mode}`]).toMatchObject({
      faultMode: mode, faultLabel: 'DIAGNOSTIC', status: 'DIAGNOSTIC', criteria: {},
      timelineStarts: expect.arrayContaining([{ initialTimelineStarts: 2, ordinaryTimelineStarts: 0,
        untaggedOrdinaryTimelineStarts: 0, graceTimelineStarts: 1, generationTimelineStarts: 0 }]),
    })
  }
})

it.each([
  [false, 'NOT EVALUATED'],
  [true, 'REHEARSAL / NOT EVIDENCE'],
] as const)('keeps diagnostic labeling separate from cell status with rehearsal=%s', (rehearsal, status) => {
  const result = matrix()
  const planned = startupCells.filter(({ condition }) => condition === 'D2-T' || condition === 'T1-T')
  for (const cell of planned) result[startupCellId(cell)].runs = reference.slice(0, 1)
  const summaries = summarizeStartupMatrix(result, rehearsal, planned)
  expect(summaries.length).toBeGreaterThan(0)
  for (const cell of summaries) expect(cell).toMatchObject({ faultLabel: 'DIAGNOSTIC', status })
})

it('reports full grace margins beside transport margins and labels incomplete observations by basis', () => {
  const result = matrix()
  const id = 'A″-D2-T-root-unthrottled-all-matching-T'
  const observed = (path: string, endMs: number | null, timeline?: TimelineTag) => ({
    path: '/api/v1/orgs/a/' + path, startMs: 10, headersMs: endMs === null ? null : endMs - 10, endMs,
    abortedMs: null, readId: path.startsWith('startup') ? 'ch-1' : null, status: endMs === null ? null : 200, timeline,
  })
  const initial = { requestId: 'tl-1', endpoint: 'initial-timeline', reason: 'initial', attempt: 1 } as const
  const reads = [observed('me', 60), observed('startup?timeline=false', 70), observed('initial-timeline', 110, initial),
    { ...observed('channels', 180), readId: 'ch-3', startMs: 140 }]
  const marks = [{ name: STARTUP_SOCKET_READY, atMs: 130, id: null, reasons: [] },
    { name: CHANNEL_READ_MARK, atMs: 139, id: 'ch-3', reasons: ['reconcile'] }]
  const armed = { name: TIMELINE_GRACE_ARMED, atMs: 90, id: null, reasons: [], timeline: initial }
  const unarmed = startupObservation('A″', 12_100, marks, reads, 80)
  const exact = startupObservation('A″', 12_100, [...marks, armed], reads, 80)
  const noHeaders = startupObservation('A″', 12_100, marks, [...reads.slice(0, 2), observed('initial-timeline', null, initial)])
  result[id].runs = [unarmed, exact, noHeaders].map((observation) => run(100, { observation }))
  const summaries = summarizeStartupMatrix(result, false)
  const cell = summaries.find((cell) => cell.id === id)!
  expect(cell.diagnostics).toMatchObject({
    a11DurationMs: { measured: { p50: 40 }, 'not-measured': { count: 1 } },
    listTimelineOverlapMs: { measured: { p50: 60 } },
    transportMargins: { source: 'max(Organization /me body end, L body end)',
      headersMs: { measured: { p50: 30 }, 'not-measured': { count: 1 } }, bodyMs: { measured: { p50: 40 } } },
    readinessMarginsBySource: {
      timelineGraceArmed: {
        gateMs: { measured: { p50: 90 } }, headersMs: { measured: { p50: 10 } }, bodyMs: { measured: { p50: 20 } },
      },
      'max(Organization /me body end, L body end, Wasm init resolved)': {
        gateMs: { 'lower-bound': { p50: 80 } }, headersMs: { estimate: { p50: 20 }, 'not-measured': { count: 1 } },
      },
    },
  })
  const markdown = renderStartupSummary([cell], false)
  expect(markdown).toContain('## all-matching-T — DIAGNOSTIC')
  for (const basis of ['estimate', 'lower-bound', 'not-measured']) expect(markdown).toContain(basis)
})
