import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { checkFirstPaintEligibility } from './first-paint-eligibility.ts'
import { parseStartupFault } from './first-paint-startup-fault.ts'
import { STARTUP_BASELINE_SHA, startupCellId, startupCellKey, startupCells as stagedCells, timelineFault,
  type StartupCell as StagedCell } from './first-paint-startup-plan.ts'

type StartupCell = Omit<StagedCell, 'arm'> & { arm: 'A' | 'B' }
const startupCells: StartupCell[] = stagedCells.filter((cell) =>
  (cell.arm === 'B' || cell.arm === 'A′') && !timelineFault(cell.condition))
  .map((cell) => ({ ...cell, arm: cell.arm === 'B' ? 'B' : 'A' }))
import { cappedStartupTimes } from './first-paint-startup-stats.ts'
import { STARTUP_THROTTLE } from './first-paint-startup-treatment.ts'

const source = { A: 'a'.repeat(40), B: STARTUP_BASELINE_SHA }
const images = { A: `sha256:${'a'.repeat(64)}`, B: `sha256:${'b'.repeat(64)}` }

function report(cell: StartupCell) {
  const fault = parseStartupFault(cell.fault)!
  const path = '/api/v1/orgs/a/startup'
  const kind = fault.kind
  const delay = kind === 'delay' ? fault.ms : 0
  const status = kind === 'status' ? fault.status : kind === 'reset' || kind === 'hang' ? null : 200
  const outcome = kind === 'reset' ? 'reset' : kind === 'hang' ? 'released' : 'response'
  const startupPath = cell.arm === 'B' ? 'no-fallback:no-startup' :
    kind === 'hang' ? 'startup-pending-at-cap' :
      kind === 'none' || delay ? 'startup' : 'no-fallback:error'
  const proxy = { path, method: 'GET', upgrade: false, startAt: 100, upstreamMs: kind === 'none' || delay ? 20 : null,
    headersAt: status === null ? null : 115 + delay, bodyEndAt: status === null ? null : 120 + delay,
    endAt: 120 + delay, proxyMs: 20 + delay, status, outcome, error: null }
  const runs = Array.from({ length: 5 }, (_, i) => ({
    run: i + 1, validityFailures: [] as string[], timeOrigin: 50, capMs: 20_000, observationEndMs: 20_000,
    timelineVisibleMs: null, fcpMs: null, delayEndToTimelineMs: null, reachedTimeline: false, lastScreenState: 'error',
    screenStates: [{ state: 'blank', startMs: 0, durationMs: 100 }, { state: 'error', startMs: 100, durationMs: 19_900 }],
    screenshots: ['error-1', '1s', '5s', 'cap'].map((label) => ({ label, requestedAtMs: 500, file: `test/${label}.png` })),
    startupPath, documentStatus: 200, wsSubscribedMs: null,
    productOutcomes: kind === 'hang' ? ['startup-pending-at-cap', 'never-reached'] : ['never-reached'],
    assets: ['js', 'css', 'wasm'].map((ext) => ({ path: `/assets/app.${ext}`, transferSize: 0, decodedBodySize: 1 })),
    appliedProfile: cell.profile === 'unthrottled' ? null : STARTUP_THROTTLE,
    proxyRequests: cell.arm === 'B' ? [] : [proxy], transportErrors: [], navigationError: null, heldRequests: 0,
    injections: kind === 'none' ? [] : [{ requestIndex: 0, fault, outcome: kind === 'hang' ? 'released' : 'applied',
      delayEndAt: delay ? 120 + delay : null, heldMs: delay || null }],
    requests: cell.arm === 'B' ? [] : [{ read: 'startup', url: `https://localhost:1234${path}`, method: 'GET',
      proxyRequestIndex: 0, startMs: 50, endMs: kind === 'hang' ? null : 70 + delay, receivedMs: status === null ? null : 65 + delay,
      upstreamMs: proxy.upstreamMs, status, failure: kind === 'reset' ? 'net::ERR_HTTP2_PROTOCOL_ERROR' : null,
      outcome: kind === 'hang' ? 'pending' : status === null ? 'failed' : 'response' }],
    startupRequests: cell.arm === 'B' ? [] : [{ proxyRequestIndex: 0, upstreamMs: proxy.upstreamMs,
      injectedDelayMs: delay, heldMs: delay || null, receivedMs: status === null ? null : 65 + delay,
      abortedMs: kind === 'reset' ? 70 : null, browserRetried: false, fallbackAtMs: null,
      fetch: { path, startMs: 50, status, headersMs: status === null ? null : 65 + delay,
        bodyEndMs: status === 200 ? 70 + delay : null, bodyValid: status === 200 ? kind !== 'invalid' : null,
        signalAborted: false, signalAbortedAtMs: null, rejectedAtMs: null, rejectionPhase: null, signalAbortedOnRejection: null },
      path: startupPath }],
    requestCountBeforeTimelineOrCap: 5, apiRequestCountBeforeTimelineOrCap: 1, fallbackReads: 0,
  }))
  return {
    scenario: 'startup-fault', startupFaultRevision: 4, startupFault: fault, arm: cell.arm, sourceSha: source[cell.arm],
    image: images[cell.arm], imageDigest: images[cell.arm], baseUrl: 'https://localhost:1234', warmupRuns: 12,
    runsPerCell: 5, summaries: [{ pathLabel: cell.path, path: cell.path === '/' ? '/' : '/o/a/c/b', cache: 'warm',
      network: cell.profile, runs: 5, validRuns: 5, reachedRuns: 0,
      fcpMs: cappedStartupTimes(runs.map(() => null)), timelineVisibleMs: cappedStartupTimes(runs.map(() => null)) }],
    rawCells: { [startupCellKey(cell)]: runs },
  }
}

it('accepts a rev 4 rehearsal even when the product never reaches the Timeline or reads fallback', () => {
  expect(checkFirstPaintEligibility(startupCells.map(report))).toEqual({ ok: true, failures: [] })
})

it.each(['startupRequests', 'injections', 'appliedProfile', 'heldRequests', 'fcpMs', 'screenshots', 'proxyRequests', 'assets',
  'startupPath', 'productOutcomes', 'documentStatus', 'wsSubscribedMs'])(
  'rejects a navigation missing %s', (field) => {
    const cell = startupCells.find((candidate) => candidate.condition === 'E3')!
    const result = report(cell)
    Reflect.deleteProperty(result.rawCells[startupCellKey(cell)][0], field)
    expect(checkFirstPaintEligibility([result]).ok).toBe(false)
  },
)

it('validates controls, cache evidence, replacement accounting and the actual logged fault', () => {
  const cell = startupCells.find(({ condition }) => condition === 'D4')!
  const result = report(cell)
  const runs = result.rawCells[startupCellKey(cell)]
  runs[0].injections[0].fault = { kind: 'delay', ms: 3_000 }
  expect(checkFirstPaintEligibility([result]).ok).toBe(false)
  runs[0].injections[0].fault = { kind: 'delay', ms: 9_000 }
  runs[0].assets[0].transferSize = 1
  expect(checkFirstPaintEligibility([result]).ok).toBe(false)
  runs[0].productOutcomes = []
  runs[0].validityFailures = ['warm_asset_cache_unconfirmed']
  runs.push({ ...runs[1], run: 6 })
  result.summaries[0].runs = 6
  expect(checkFirstPaintEligibility([result]).ok).toBe(true)
  const none = report(startupCells.find(({ arm, condition }) => arm === 'A' && condition === 'F0')!)
  Object.values(none.rawCells)[0][0].injections.push(runs[0].injections[0])
  expect(checkFirstPaintEligibility([none]).ok).toBe(false)
})

it('runs the shell gate on exactly the complete rehearsal matrix and rejects missing or swapped cells', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fp1173-gate-test-'))
  const gate = fileURLToPath(new URL('./first-paint-startup-gate.sh', import.meta.url))
  function runGate() {
    const result = spawnSync(gate, ['--reh', dir, '--expect', '44'], {
      encoding: 'utf8', env: { ...process.env, PATH: `${process.execPath.slice(0, process.execPath.lastIndexOf('/'))}:${process.env.PATH}` },
    })
    return { status: result.status, error: result.stderr }
  }
  try {
    const manifestFile = join(dir, 'matrix.json')
    const manifest = {
      mode: '--rehearsal', outcome: 'COMPLETE', startupFaultRevision: 4, seed: 1173,
      images, pins: { A: { sha: source.A }, B: { sha: source.B } },
    }
    writeFileSync(manifestFile, JSON.stringify(manifest))
    expect(runGate()).toMatchObject({ status: 1, error: expect.stringContaining('Missing rehearsal cell') })
    for (const cell of startupCells) {
      const path = join(dir, startupCellId(cell))
      mkdirSync(path)
      writeFileSync(join(path, 'results.json'), JSON.stringify(report(cell)))
    }
    expect(runGate()).toEqual({ status: 0, error: '' })
    writeFileSync(manifestFile, JSON.stringify({ ...manifest, startupFaultRevision: 3 }))
    expect(runGate()).toMatchObject({ status: 1, error: expect.stringContaining('Expected a rev 4 rehearsal matrix') })
    writeFileSync(manifestFile, JSON.stringify(manifest))
    const firstReport = join(dir, startupCellId(startupCells[0]), 'results.json')
    writeFileSync(firstReport, JSON.stringify({ ...report(startupCells[0]), startupFaultRevision: 3 }))
    expect(runGate()).toMatchObject({ status: 1, error: expect.stringContaining('Expected a rev 4 startup-fault cell report') })
    const instrumented = report(startupCells[0])
    for (const runs of Object.values(instrumented.rawCells)) {
      for (const run of runs) Object.assign(run, { wasmInitMs: 3.25 })
    }
    Object.assign(instrumented.summaries[0], { wasmInitMs: { observed: 5, p50: 3.25, p95: 3.25 } })
    writeFileSync(firstReport, JSON.stringify(instrumented))
    expect(runGate()).toEqual({ status: 0, error: '' })
    writeFileSync(firstReport, JSON.stringify(report(startupCells[1])))
    expect(runGate()).toMatchObject({ status: 1, error: expect.stringContaining('cell identity differs') })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('accepts a zero-injection product miss and rejects malformed path or censoring evidence', () => {
  const cell = startupCells.find(({ condition }) => condition === 'T1')!
  const result = report(cell)
  const first = result.rawCells[startupCellKey(cell)][0]
  first.startupRequests[0].abortedMs = 123
  expect(checkFirstPaintEligibility([result]).ok).toBe(false)
  first.startupRequests.length = first.proxyRequests.length = first.requests.length = first.injections.length = 0
  first.startupPath = 'no-fallback:no-startup'
  first.productOutcomes = ['startup-not-sent', 'never-reached']
  first.documentStatus = 503
  first.assets.length = 0
  expect(checkFirstPaintEligibility([result]).ok).toBe(true)
  result.summaries[0].timelineVisibleMs.censoredCount = 0
  expect(checkFirstPaintEligibility([result]).ok).toBe(false)
})
