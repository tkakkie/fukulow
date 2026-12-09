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
import { faultLabel, faultTarget, isStagedArm, plannedStartupCells, STARTUP_PINS, STARTUP_REHEARSAL_LABEL,
  startupCellId, startupCellKey, startupCells, startupGroup, type StartupCell } from './first-paint-startup-plan.ts'
import { checkStagedStartupReport } from './first-paint-startup-report.ts'
import { startupMatrix, type RoundLog, type ScheduleResult } from './first-paint-startup-schedule.ts'
import { STARTUP_THROTTLE } from './first-paint-startup-treatment.ts'
import { renderStartupSummary, summarizeStartupCriteria, summarizeStartupMatrix } from './first-paint-startup-summary.ts'

const source = STARTUP_PINS
const images = { A: `sha256:${'a'.repeat(64)}`, B: `sha256:${'b'.repeat(64)}`, 'A′': `sha256:${'c'.repeat(64)}`, 'A″': `sha256:${'d'.repeat(64)}` }
const org = '/api/v1/orgs/a'
const aPrimeF0 = startupCells.find((cell) => isStagedArm(cell.arm) && cell.condition === 'F0')!
const reportPath = (id: string) => join('attempts', `r1-${id}`, 'results.json')

function fakeProxy(path: string, startMs: number, upstreamMs: number, fault = parseStartupFault('none')!): ProxyRequest {
  const startAt = 1_000 + startMs
  const endAt = startAt + (fault.kind === 'delay' ? fault.ms + upstreamMs : fault.kind === 'hang' ? 10_000 : upstreamMs)
  const aborted = fault.kind === 'hang' || fault.kind === 'reset'
  const dispatched = !(aborted || fault.kind === 'status' || fault.kind === 'invalid')
  return { path, method: 'GET', upgrade: false, startAt, upstreamMs: dispatched ? upstreamMs : null, timeline: null,
    transfer: { upstreamDispatchAt: dispatched ? startAt : null, upstreamCompleteAt: dispatched ? startAt + upstreamMs : null,
      upstreamBodyBytes: dispatched ? 42 : 0, downstreamBodyBytes: aborted ? 0 : 42 },
    endAt, headersAt: aborted ? null : endAt, bodyEndAt: aborted ? null : endAt, proxyMs: endAt - startAt,
    outcome: fault.kind === 'hang' ? 'client-abort' : fault.kind === 'reset' ? 'reset' : 'response',
    status: aborted ? null : fault.kind === 'status' ? fault.status : 200, error: null }
}

function report(cell: StartupCell, mode: '--rehearsal' | '--formal' = '--rehearsal', round = 1) {
  const fault = parseStartupFault(cell.fault)!
  const target = faultTarget(cell)
  const timelineVisibleMs = cell.condition === 'F0' ? 100 : 10_100
  const observationCutoff = timelineVisibleMs + 12_000
  const appliedProfile = cell.profile === 'throttled' ? STARTUP_THROTTLE : null
  const proxyRequests = [fakeProxy(`${org}/me`, 19, 3)]
  if (cell.arm !== 'B') proxyRequests.push(fakeProxy(`${org}/startup${isStagedArm(cell.arm) ? '?timeline=false' : ''}`,
    20, 5, target === 'timeline' ? undefined : fault))
  if (isStagedArm(cell.arm)) proxyRequests.push(fakeProxy(`${org}/initial-timeline`, 21, 2, target === 'timeline' ? fault : undefined))
  const injectionIndex = target === 'timeline' ? 2 : 1
  const holdEnd = fault.kind === 'delay' ? proxyRequests[injectionIndex].endAt : null
  const injections: StartupInjection[] = fault.kind === 'none' ? [] : [{
    requestIndex: injectionIndex, fault, outcome: fault.kind === 'hang' ? 'released' as const : 'applied' as const,
    delayEndAt: holdEnd, heldMs: fault.kind === 'delay' ? fault.ms : null,
  }]
  if (cell.arm === 'A″') proxyRequests[2].timeline = { requestId: 'tl-1', endpoint: 'initial-timeline', attempt: 1, reason: 'initial' }
  const observed = proxyRequests.map((entry, proxyRequestIndex) => ({
    proxyRequestIndex, timeline: entry.timeline!, status: entry.headersAt === null ? null : entry.status,
    failedMs: entry.outcome === 'client-abort' || entry.outcome === 'reset' ? entry.endAt! - 1_000 : null, failure: null,
    path: entry.path, startMs: entry.startAt - 1_000,
    headersMs: entry.headersAt === null ? null : entry.headersAt - 1_000, endMs: entry.bodyEndAt === null ? null : entry.bodyEndAt - 1_000,
    readId: entry.path.includes('timeline=false') ? 'ch-1' : null,
    abortedMs: entry.outcome === 'client-abort' ? entry.endAt! - 1_000 : null,
  }))
  const markName = isStagedArm(cell.arm) ? STARTUP_LIST_VISIBLE : 'first-paint:channel-list-visible'
  const readyName = isStagedArm(cell.arm) ? STARTUP_SOCKET_READY : 'first-paint:activity-ready'
  const observation = startupObservation(cell.arm, observationCutoff, [
    ...(isStagedArm(cell.arm) ? [{ name: CHANNEL_READ_MARK, atMs: 19, id: 'ch-1', reasons: ['initial', 'startup-list'] }] : []),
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
    return { ...evidence, ...scoreStartupNavigation(evidence, fault, cell.profile, cell.arm, target, cell.faultMode),
      ...(cell.arm !== 'B' ? { interleaveIndex: index * startupGroup(cell, round).length +
        startupGroup(cell, round).findIndex(({ arm }) => arm === cell.arm) + 1 } : {}) }
  })
  const summary = summarizeStartupCell(cell.path, cell.path === '/' ? '/' : '/o/a/c/b', cell.profile, runs)
  return {
    scenario: 'startup-fault', startupFaultRevision: STARTUP_FAULT_REVISION, startupFault: fault, arm: cell.arm, target, mode,
    faultMode: cell.faultMode, faultLabel: faultLabel(cell.faultMode, target === 'timeline'),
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

function matrix(diagnostic = true, requestTracing = false) {
  const tFaultModes = diagnostic ? ['first-only', 'all-matching-T'] as const : ['first-only'] as const
  const planned = plannedStartupCells(tFaultModes)
  const dir = directory = mkdtempSync(join(tmpdir(), 'fp1367-gate-test-'))
  const manifestPath = join(dir, 'matrix.json')
  const summaryPath = join(dir, 'summary.json')
  const order = startupMatrix(1367, 4, planned).map((cells) => cells.map(startupCellId))
  const manifest = {
    mode: '--rehearsal', label: STARTUP_REHEARSAL_LABEL, outcome: 'COMPLETE', startupFaultRevision: STARTUP_FAULT_REVISION,
    seed: 1367, scoredRuns: 5, warmupRuns: 12, images, imageRevisions: source, tFaultModes, order,
    ...(diagnostic ? { diagnostic: 'DIAGNOSTIC' } : {}),
    ...(requestTracing ? { requestTracing } : {}),
    pins: Object.fromEntries(Object.entries(source).map(([arm, sha]) => [arm, { sha, image: arm }])),
    attempts: [{ round: 1, makeUp: false, order: order[0], hostFailures: [], voidCells: [], cells: order[0].map((id) => ({ id, settleWaitSeconds: 15, load1AtStart: 2, inCellLoad1Max: 2 })) }] as RoundLog[],
  }
  const selected: ScheduleResult = {}
  for (const cell of planned) {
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
    const summaries = summarizeStartupMatrix(selected, true, planned, requestTracing)
      .map((cell) => ({ ...cell, reports: selected[cell.id].reports }))
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, rehearsalChecks: summarizeStartupCriteria(summaries, true) }))
    writeFileSync(summaryPath, JSON.stringify(summaries))
    writeFileSync(join(dir, 'summary.md'), renderStartupSummary(summaries, true))
  }
  writeSummaries()
  return { dir, manifestPath, summaryPath, manifest, selected, writeSummaries }
}

const gateDirections = 'Rev 6 startup-fault results require the #1367 rehearsal gate. ' +
  'Run node web/scripts/first-paint-startup-gate.ts --reh <rehearsal-dir>'

it('redirects a valid rev 6 A′ rehearsal cell from the generic eligibility CLI', () => {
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
])('rejects rev 6 eligibility with $name', ({ corrupt, error }) => {
  const cell = startupCells.find(({ condition }) => condition === 'D2-T')!
  const result = report(cell)
  corrupt(result.rawCells[startupCellKey(cell)][0])
  expect(checkStagedStartupReport(result, cell, '--rehearsal', source[cell.arm], images[cell.arm]))
    .toEqual([`Navigation 1: ${error}`])
  expect(checkFirstPaintEligibility([result])).toEqual({ ok: false, failures: [`Result 1: ${gateDirections}`] })
})

it.each([false, true])('checks the exact rehearsal cell set with all-matching-T enabled=%s', (diagnostic) => {
  const { dir } = matrix(diagnostic, diagnostic)
  const summaries = checkStartupRehearsal(dir)
  expect(summaries).toHaveLength(diagnostic ? 120 : 104)
  expect(summaries.every(({ requestTraces }) =>
    diagnostic ? requestTraces?.navigations.length === 5 : requestTraces === undefined)).toBe(true)
  expect(summaries.every(({ status, criteria }) => status === STARTUP_REHEARSAL_LABEL && !Object.keys(criteria).length)).toBe(true)
  const legacy = {
    C1: { MET: 40 }, C2: { 'NOT MET': 16 }, C3: { 'NOT MET': 20 }, C4: { 'NOT MET': 36 },
    C5: { MET: 4 }, C6: { MET: 8 }, C7: { MET: 4 },
  }
  expect(summarizeStartupCriteria(summaries, true)).toMatchObject({ 'A′': legacy, 'A″': legacy })
  expect(summaries.filter(({ faultMode }) => faultMode === 'all-matching-T').every((cell) =>
    cell.faultLabel === 'DIAGNOSTIC' && Object.keys(cell.rehearsalChecks ?? {}).length === 0)).toBe(true)
  const timelineHang = summaries.find(({ condition }) => condition === 'T1-T')
  expect(timelineHang?.faultLabel).toBe('DIAGNOSTIC')
  expect(timelineHang?.rehearsalChecks).toEqual({})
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
  expect(() => checkStartupRehearsal(dir)).toThrow('Expected a rev 6 rehearsal matrix')
  writeFileSync(manifestPath, savedManifest)
  const id = startupCellId(aPrimeF0)
  const path = join(dir, reportPath(id))
  const result = report(aPrimeF0)
  result.rawCells[startupCellKey(aPrimeF0)][0].interleaveIndex = 1
  writeFileSync(path, JSON.stringify(result))
  expect(() => checkStartupRehearsal(dir)).toThrow('missing same-round interleaved group evidence')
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
  for (const run of validStartupRuns(runs)) {
    run.proxyRequests[0].path = '/api/v1/orgs/other/me'
    run.observation!.requests[0].path = run.proxyRequests[0].path
  }
  selected[id].runs = validStartupRuns(runs)
  writeFileSync(join(dir, reportPath(id)), JSON.stringify(result))
  writeSummaries()
  expect(() => checkStartupRehearsal(dir)).toThrow(`Missing rehearsal inputs for ${id} C7`)
})

it('rejects wrong pins, missing diagnostics and a forged criterion total', () => {
  const { dir, manifestPath } = matrix()
  const saved = JSON.parse(readFileSync(manifestPath, 'utf8'))
  writeFileSync(manifestPath, JSON.stringify({ ...saved, imageRevisions: { ...source, 'A″': source['A′'] } }))
  expect(() => checkStartupRehearsal(dir)).toThrow('Invalid rehearsal source pins or image revisions')
  writeFileSync(manifestPath, JSON.stringify({ ...saved, rehearsalChecks: {} }))
  expect(() => checkStartupRehearsal(dir)).toThrow('criterion totals disagree')
  writeFileSync(manifestPath, JSON.stringify(saved))
  const diagnostic = startupCells.find(({ faultMode }) => faultMode === 'all-matching-T')!
  const path = join(dir, reportPath(startupCellId(diagnostic)))
  const result = report(diagnostic)
  result.faultMode = 'first-only'
  writeFileSync(path, JSON.stringify(result))
  expect(() => checkStartupRehearsal(dir)).toThrow('different startup cell')
  rmSync(join(dir, startupCellId(diagnostic)))
  expect(() => checkStartupRehearsal(dir)).toThrow('Missing rehearsal cell')
})

it('checks non-F0 pairs and refuses reports outside the ledger round', () => {
  const { dir } = matrix()
  const cell = startupCells.find(({ arm, faultMode }) => arm === 'A″' && faultMode === 'all-matching-T')!
  const id = startupCellId(cell)
  const path = join(dir, reportPath(id))
  const result = report(cell)
  result.rawCells[startupCellKey(cell)][0].interleaveIndex = 1
  writeFileSync(path, JSON.stringify(result))
  expect(() => checkStartupRehearsal(dir)).toThrow('missing same-round interleaved group evidence')
  const replacement = path.replace('/r1-', '/r2-')
  mkdirSync(dirname(replacement))
  writeFileSync(replacement, JSON.stringify(report(cell)))
  rmSync(join(dir, id))
  symlinkSync(dirname(replacement), join(dir, id), 'dir')
  expect(() => checkStartupRehearsal(dir)).toThrow('missing accepted same-round rehearsal report')
})

it('accepts a full F0 triplet made up in reverse order after round one', () => {
  const { dir, manifest, selected, writeSummaries } = matrix()
  const group = startupGroup(aPrimeF0, 2)
  for (const cell of group) {
    const id = startupCellId(cell)
    const relativePath = reportPath(id).replace('/r1-', '/r2-')
    const path = join(dir, relativePath)
    const result = report(cell, '--rehearsal', 2)
    mkdirSync(dirname(path))
    writeFileSync(path, JSON.stringify(result))
    rmSync(join(dir, id))
    symlinkSync(dirname(relativePath), join(dir, id), 'dir')
    selected[id] = { runs: validStartupRuns(result.rawCells[startupCellKey(cell)]), reports: [relativePath], failures: [] }
  }
  manifest.attempts[0].voidCells.push(...group.map(startupCellId))
  const id = startupCellId(aPrimeF0)
  manifest.attempts.push({ round: 2, makeUp: true, order: [id], hostFailures: [], voidCells: [], cells: [{ id, settleWaitSeconds: 15, load1AtStart: 2, inCellLoad1Max: 2 }] })
  writeSummaries()
  expect(checkStartupRehearsal(dir)).toHaveLength(120)
})
