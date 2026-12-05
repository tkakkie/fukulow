import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { checkFirstPaintEligibility } from './first-paint-eligibility.ts'
import { STARTUP_FAULT_REVISION, summarizeStartupCell, type StartupAttempt, validStartupRuns } from './first-paint-startup-cells.ts'
import { parseStartupFault, type ProxyRequest, type StartupInjection } from './first-paint-startup-fault.ts'
import { checkStartupRehearsal } from './first-paint-startup-gate.ts'
import { startupObservation, STARTUP_LIST_VISIBLE, STARTUP_SOCKET_READY, CHANNEL_READ_MARK } from './first-paint-startup-observation.ts'
import { scoreStartupNavigation } from './first-paint-startup-outcome.ts'
import { faultTarget, isF0Pair, STARTUP_BASELINE_SHA, STARTUP_COMBINED_SHA, STARTUP_REHEARSAL_LABEL,
  startupCellId, startupCellKey, startupCells, type StartupCell } from './first-paint-startup-plan.ts'
import { checkStagedStartupReport } from './first-paint-startup-report.ts'
import type { ScheduleResult } from './first-paint-startup-schedule.ts'
import { STARTUP_THROTTLE } from './first-paint-startup-treatment.ts'
import { summarizeStartupCriteria, summarizeStartupMatrix } from './first-paint-startup-summary.ts'

const source = { A: STARTUP_COMBINED_SHA, B: STARTUP_BASELINE_SHA, 'A′': 'c'.repeat(40) }
const images = { A: `sha256:${'a'.repeat(64)}`, B: `sha256:${'b'.repeat(64)}`, 'A′': `sha256:${'c'.repeat(64)}` }
const org = '/api/v1/orgs/a'
const aPrimeF0 = startupCells.find((cell) => cell.arm === 'A′' && cell.condition === 'F0')!
const reportPath = (id: string) => join('attempts', `r1-${id}`, 'results.json')

function fakeProxy(path: string, startMs: number, upstreamMs: number, fault = parseStartupFault('none')!): ProxyRequest {
  const startAt = 1_000 + startMs
  const endAt = startAt + (fault.kind === 'delay' ? fault.ms + upstreamMs : fault.kind === 'hang' ? 10_000 : upstreamMs)
  const aborted = fault.kind === 'hang' || fault.kind === 'reset'
  return { path, method: 'GET', upgrade: false, startAt, upstreamMs: aborted ? null : upstreamMs,
    endAt, headersAt: aborted ? null : endAt, bodyEndAt: aborted ? null : endAt, proxyMs: endAt - startAt,
    outcome: fault.kind === 'hang' ? 'client-abort' : fault.kind === 'reset' ? 'reset' : 'response',
    status: aborted ? null : fault.kind === 'status' ? fault.status : 200, error: null }
}

function report(cell: StartupCell, mode: '--rehearsal' | '--formal' = '--rehearsal') {
  const fault = parseStartupFault(cell.fault)!
  const target = faultTarget(cell)
  const timelineVisibleMs = cell.condition === 'F0' ? 100 : 10_100
  const observationCutoff = timelineVisibleMs + 12_000
  const appliedProfile = cell.profile === 'throttled' ? STARTUP_THROTTLE : null
  const proxyRequests = [fakeProxy(`${org}/me`, 19, 3)]
  if (cell.arm !== 'B') proxyRequests.push(fakeProxy(`${org}/startup${cell.arm === 'A′' ? '?timeline=false' : ''}`,
    20, 5, target === 'timeline' ? undefined : fault))
  if (cell.arm === 'A′') proxyRequests.push(fakeProxy(`${org}/initial-timeline`, 21, 2, target === 'timeline' ? fault : undefined))
  const injectionIndex = target === 'timeline' ? 2 : 1
  const holdEnd = fault.kind === 'delay' ? proxyRequests[injectionIndex].endAt : null
  const injections: StartupInjection[] = fault.kind === 'none' ? [] : [{
    requestIndex: injectionIndex, fault, outcome: fault.kind === 'hang' ? 'released' as const : 'applied' as const,
    delayEndAt: holdEnd, heldMs: fault.kind === 'delay' ? fault.ms : null,
  }]
  const observed = proxyRequests.slice(1).map((entry) => ({
    path: entry.path, startMs: entry.startAt - 1_000,
    headersMs: entry.headersAt === null ? null : entry.headersAt - 1_000, endMs: entry.endAt! - 1_000,
    readId: entry.path.includes('timeline=false') ? 'ch-1' : null, abortedMs: null,
  }))
  const markName = cell.arm === 'A′' ? STARTUP_LIST_VISIBLE : 'first-paint:channel-list-visible'
  const readyName = cell.arm === 'A′' ? STARTUP_SOCKET_READY : 'first-paint:activity-ready'
  const observation = startupObservation(cell.arm, observationCutoff, [
    ...(cell.arm === 'A′' ? [{ name: CHANNEL_READ_MARK, atMs: 19, id: 'ch-1', reasons: ['initial', 'startup-list'] }] : []),
    { name: markName, atMs: timelineVisibleMs, id: null, reasons: [] },
    { name: readyName, atMs: timelineVisibleMs + 5, id: null, reasons: [] },
  ], observed)
  const startupPath = cell.arm === 'B' ? 'no-fallback:no-startup' as const : 'startup' as const
  const runs = Array.from({ length: 5 }, (_, index) => {
    const evidence = {
      run: index + 1, timelineVisibleMs, observationEndMs: timelineVisibleMs, fcpMs: 20, wasmInitMs: null, observation,
      timeOrigin: 1_000, capMs: 20_000, reachedTimeline: true, lastScreenState: 'timeline' as const,
      screenStates: [{ state: 'blank' as const, startMs: 0, durationMs: timelineVisibleMs },
        { state: 'timeline' as const, startMs: timelineVisibleMs, durationMs: 0 }],
      screenshots: ['1s', '5s', 'timeline'].map((label) => ({ label, requestedAtMs: 10, file: 'test.png' })),
      documentStatus: 200, navigationError: null, transportErrors: [], heldRequests: 0,
      appliedProfile, wsSubscribedMs: null, delayEndToTimelineMs: null,
      assets: ['js', 'css', 'wasm'].map((ext) => ({ path: `/assets/app.${ext}`, transferSize: 0, decodedBodySize: 1 })),
      proxyRequests, injections, startupPath, requests: [], requestCountBeforeTimelineOrCap: 5,
      apiRequestCountBeforeTimelineOrCap: 2, fallbackReads: 0,
      startupRequests: cell.arm === 'B' ? [] : [{
        proxyRequestIndex: 1, upstreamMs: proxyRequests[1].upstreamMs,
        injectedDelayMs: target !== 'timeline' && fault.kind === 'delay' ? fault.ms : 0,
        heldMs: null, receivedMs: null, abortedMs: null, browserRetried: false, fallbackAtMs: null, fetch: null,
        path: 'startup' as const,
      }],
    }
    return { ...evidence, ...scoreStartupNavigation(evidence, fault, cell.profile, cell.arm, target),
      ...(isF0Pair(cell) ? { interleaveIndex: index * 2 + (cell.arm === 'A' ? 1 : 2) } : {}) }
  })
  const summary = summarizeStartupCell(cell.path, cell.path === '/' ? '/' : '/o/a/c/b', cell.profile, runs)
  return {
    scenario: 'startup-fault', startupFaultRevision: STARTUP_FAULT_REVISION, startupFault: fault, arm: cell.arm, target, mode,
    label: mode === '--rehearsal' ? STARTUP_REHEARSAL_LABEL : undefined,
    sourceSha: source[cell.arm], imageDigest: images[cell.arm], image: images[cell.arm],
    baseUrl: 'https://localhost:1234', warmupRuns: 12, runsPerCell: 5, summaries: [summary],
    rawCells: { [startupCellKey(cell)]: runs },
  }
}

let directory: string | undefined
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
  directory = undefined
})

function matrix() {
  const dir = directory = mkdtempSync(join(tmpdir(), 'fp1367-gate-test-'))
  const manifestPath = join(dir, 'matrix.json')
  const summaryPath = join(dir, 'summary.json')
  const manifest = {
    mode: '--rehearsal', label: STARTUP_REHEARSAL_LABEL, outcome: 'COMPLETE', startupFaultRevision: STARTUP_FAULT_REVISION,
    seed: 1367, scoredRuns: 5, warmupRuns: 12, images, pins: Object.fromEntries(Object.entries(source).map(([arm, sha]) => [arm, { sha }])),
  }
  const selected: ScheduleResult = {}
  for (const cell of startupCells) {
    const id = startupCellId(cell)
    const result = report(cell)
    const relativePath = reportPath(id)
    const path = join(dir, relativePath)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(result))
    symlinkSync(dirname(relativePath), join(dir, id), 'dir')
    selected[id] = { runs: validStartupRuns(result.rawCells[startupCellKey(cell)]), reports: [relativePath], failures: [] }
  }
  function writeSummaries() {
    const summaries = summarizeStartupMatrix(selected, true).map((cell) => ({ ...cell, reports: selected[cell.id].reports }))
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, rehearsalChecks: summarizeStartupCriteria(summaries, true) }))
    writeFileSync(summaryPath, JSON.stringify(summaries))
  }
  writeSummaries()
  return { dir, manifestPath, summaryPath, manifest, selected, writeSummaries }
}

const gateDirections = 'Rev 5 startup-fault results require the #1367 rehearsal gate. ' +
  'Run node web/scripts/first-paint-startup-gate.ts --reh <rehearsal-dir>'

it('redirects a valid rev 5 A′ rehearsal cell from the generic eligibility CLI', () => {
  const result = report(aPrimeF0)
  expect(checkStagedStartupReport(result, aPrimeF0, '--rehearsal', source['A′'], images['A′'])).toEqual([])
  const dir = directory = mkdtempSync(join(tmpdir(), 'fp1367-eligibility-test-'))
  const path = join(dir, 'results.json')
  writeFileSync(path, JSON.stringify(result))
  const script = fileURLToPath(new URL('./first-paint-eligibility.ts', import.meta.url))
  expect(spawnSync(process.execPath, [script, path], { encoding: 'utf8' })).toMatchObject({
    status: 1, stderr: `${path}: Result 1: ${gateDirections}\n`,
  })
})

type FixtureNavigation = ReturnType<typeof report>['rawCells'][string][number]

it.each([
  {
    name: 'a failed fault injection',
    corrupt: (run: FixtureNavigation) => { run.injections[0].outcome = 'failed' },
    error: 'recorded outcomes disagree with captured evidence',
  },
  {
    name: 'missing observation data',
    corrupt: (run: FixtureNavigation) => { Reflect.deleteProperty(run, 'observation') },
    error: 'malformed startup observation',
  },
  {
    name: 'a shortened 12-second observation window',
    corrupt: (run: FixtureNavigation) => { run.observation.cutoffMs -= 1 },
    error: 'malformed startup observation',
  },
  {
    name: 'missing warm-cache validity evidence',
    corrupt: (run: FixtureNavigation) => { run.assets = [] },
    error: 'recorded outcomes disagree with captured evidence',
  },
])('rejects rev 5 eligibility with $name', ({ corrupt, error }) => {
  const cell = startupCells.find(({ condition }) => condition === 'D2-T')!
  const result = report(cell)
  corrupt(result.rawCells[startupCellKey(cell)][0])
  expect(checkStagedStartupReport(result, cell, '--rehearsal', source[cell.arm], images[cell.arm]))
    .toEqual([`Navigation 1: ${error}`])
  expect(checkFirstPaintEligibility([result])).toEqual({ ok: false, failures: [`Result 1: ${gateDirections}`] })
})

it('checks all 56 rehearsal cells with formal scoring code and marks the criteria as rehearsal', () => {
  const { dir } = matrix()
  const summaries = checkStartupRehearsal(dir)
  expect(summaries).toHaveLength(56)
  expect(summaries.every(({ status, criteria }) => status === STARTUP_REHEARSAL_LABEL && !Object.keys(criteria).length)).toBe(true)
  expect(summarizeStartupCriteria(summaries, true)).toMatchObject({
    C1: { MET: 40 }, C2: { 'NOT MET': 16 }, C3: { 'NOT MET': 20 }, C4: { 'NOT MET': 36 },
    C5: { MET: 4 }, C6: { MET: 8 }, C7: { MET: 4 },
  })
  expect(summaries.find(({ condition }) => condition === 'T1-T')?.rehearsalChecks).toEqual({})
})

it('rejects wrong fault routing, missing observation evidence and changed validity outcomes in formal and rehearsal reports', () => {
  for (const mode of ['--formal', '--rehearsal'] as const) {
    const cell = startupCells.find((cell) => cell.condition === 'D2-T')!
    const result = report(cell, mode)
    const check = () => checkStagedStartupReport(result, cell, mode, source[cell.arm], images[cell.arm])
    expect(check()).toEqual([])
    result.target = 'list'
    expect(check()).toEqual(['Report identifies a different startup cell'])
    result.target = 'timeline'
    const run = result.rawCells[startupCellKey(cell)][0]
    run.observation.cutoffMs -= 1
    expect(check()[0]).toContain('malformed startup observation')
    run.observation.cutoffMs += 1
    run.injections[0].outcome = 'failed'
    expect(check()[0]).toContain('recorded outcomes disagree')
  }
})

it('rejects formal input, missing cells, changed interleaving and inconsistent rehearsal summaries', () => {
  const { dir, manifest, manifestPath, summaryPath } = matrix()
  const savedManifest = readFileSync(manifestPath)
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, mode: '--formal' }))
  expect(() => checkStartupRehearsal(dir)).toThrow('Expected a rev 5 rehearsal matrix')
  writeFileSync(manifestPath, savedManifest)
  const id = startupCellId(aPrimeF0)
  const path = join(dir, reportPath(id))
  const result = report(aPrimeF0)
  result.rawCells[startupCellKey(aPrimeF0)][0].interleaveIndex = 1
  writeFileSync(path, JSON.stringify(result))
  expect(() => checkStartupRehearsal(dir)).toThrow('missing same-round interleaved A-F0 evidence')
  writeFileSync(path, JSON.stringify(report(aPrimeF0)))
  writeFileSync(summaryPath, '[]')
  expect(() => checkStartupRehearsal(dir)).toThrow('summary disagrees')
  rmSync(join(dir, id))
  expect(() => checkStartupRehearsal(dir)).toThrow('Missing rehearsal cell')
})

it('rejects an otherwise complete rehearsal when a C7 upstream input is missing', () => {
  const { dir, selected, writeSummaries } = matrix()
  const cell = aPrimeF0
  const id = startupCellId(cell)
  const result = report(cell)
  const runs: StartupAttempt[] = result.rawCells[startupCellKey(cell)]
  for (const run of validStartupRuns(runs)) run.proxyRequests[0].upstreamMs = null
  selected[id].runs = validStartupRuns(runs)
  writeFileSync(join(dir, reportPath(id)), JSON.stringify(result))
  writeSummaries()
  expect(() => checkStartupRehearsal(dir)).toThrow(`Missing rehearsal inputs for ${id} C7`)
})
