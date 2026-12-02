import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import type { ProxyDelayCheck } from './first-paint-delay-proxy-check.ts'
import { checkFirstPaintEligibility } from './first-paint-eligibility.ts'
import {
  accessSwitchBackScenarios,
  summarizeAccessSwitchBackCell,
  type AccessSwitchBackRunMetrics,
  type AccessSwitchBackScenario,
  type ScenarioNetworkProfile,
} from './first-paint-scenarios-summary.ts'

const [confirmed, unconfirmed, revoked] = accessSwitchBackScenarios
const cellKey = (scenario: AccessSwitchBackScenario, rtt = 0) => `${scenario}|rtt-${rtt}ms|warm`

function reportFor(
  scenario: AccessSwitchBackScenario,
  rttProfilesMs = scenario === revoked ? [0] : [0, 80, 250],
) {
  const isRevoked = scenario === revoked
  const runsPerCell = 2
  const cells = rttProfilesMs.map((rttMs) => {
    const network: ScenarioNetworkProfile = { label: `rtt-${rttMs}ms`, rttMs, cdp: null }
    const runs: AccessSwitchBackRunMetrics[] = [1, 2].map((run) => ({
      run, valid: true, invalidReason: null, expectedRowCount: 50, targetChannelMatched: true,
      firstRowMs: isRevoked ? null : 12, timelinePaintedMs: isRevoked ? null : 20,
      skeletonSeen: scenario !== confirmed, listTimelineCalls: scenario === confirmed ? 0 : 1,
      wsResubscribedMs: isRevoked ? null : 10, apiCalls: [], refreshWaitMs: scenario === confirmed ? 100 : null,
      rowPainted: !isRevoked, rowPaintedBeforeSubscribed: scenario === confirmed,
      exposureObserved: false, targetFrames: 10, unavailableShown: isRevoked,
    }))
    const protocol = { baselineMs: 3, delayedMs: 3 + rttMs, addedMs: rttMs, passed: true }
    const check: ProxyDelayCheck = {
      rttMs, toleranceMs: 25, samplesPerProtocol: 3, bandwidth: 'unlimited',
      http: { ...protocol }, websocket: { ...protocol }, passed: true,
    }
    return { key: cellKey(scenario, rttMs), runs, check, summary: summarizeAccessSwitchBackCell(scenario, network, runs) }
  })
  return {
    scenario, arm: 'after', runsPerCell, rttProfilesMs,
    summaries: cells.map(({ summary }) => summary),
    rawCells: Object.fromEntries(cells.map(({ key, runs }) => [key, runs])),
    delayProxy: {
      bandwidth: 'unlimited', phase: 'timed-return',
      selfTests: Object.fromEntries(cells.map(({ key, check }) => [key, check])),
    },
  }
}

test.each(accessSwitchBackScenarios)('accepts a complete %s report', (scenario) => {
  expect(checkFirstPaintEligibility([reportFor(scenario)])).toEqual({ ok: true, failures: [] })
})

test.each(accessSwitchBackScenarios)('requires recorded RTTs for %s', (scenario) => {
  const { rttProfilesMs, ...report } = reportFor(scenario)
  expect(checkFirstPaintEligibility([report]).failures).toEqual([
    expect.stringContaining(`${scenario} requires rttProfilesMs`),
  ])
})

test('rejects a missing or extra switch-back summary key relative to the recorded RTTs', () => {
  const report = reportFor(confirmed)
  const key = cellKey(confirmed, 80)
  const { [key]: omitted, ...rawCells } = report.rawCells
  const summaries = report.summaries.filter(({ rttMs }) => rttMs !== 80)
  expect(checkFirstPaintEligibility([{ ...report, summaries, rawCells }]).failures).toEqual([
    `Result 1: ${key}: missing summary`,
  ])
  expect(checkFirstPaintEligibility([{ ...report, rttProfilesMs: [0, 250] }]).failures).toEqual([
    expect.stringContaining('requires RTT profiles of 0, 80, and 250 ms'),
    `Result 1: ${key}: unexpected summary`,
  ])
})

test.each([confirmed, unconfirmed])('requires the exact RTT set for %s', (scenario) => {
  for (const profiles of [[0], [0, 80, 250, 500]]) {
    expect(checkFirstPaintEligibility([reportFor(scenario, profiles)])).toEqual({
      ok: false, failures: [`Result 1: ${scenario} requires RTT profiles of 0, 80, and 250 ms`],
    })
  }
  const report = reportFor(scenario, [250, 0, 80])
  expect(checkFirstPaintEligibility([report]).ok).toBe(true)
  for (const rttProfilesMs of [[0, 80, 250, 250], [0, 80, 80]]) {
    expect(checkFirstPaintEligibility([{ ...report, rttProfilesMs }]).failures)
      .toContain(`Result 1: ${scenario} requires RTT profiles of 0, 80, and 250 ms`)
  }
})

test('requires the after arm and a single 0 ms RTT for the revoked control', () => {
  const report = reportFor(revoked)
  expect(checkFirstPaintEligibility([{ ...report, arm: 'before', rttProfilesMs: [0, 80] }]).failures).toEqual([
    expect.stringContaining('requires the after arm'),
    expect.stringContaining('requires a single 0 ms RTT profile'),
    expect.stringContaining(`${cellKey(revoked, 80)}: missing summary`),
  ])
})

test.each(accessSwitchBackScenarios)('requires passing HTTP and WebSocket self-tests for every %s cell', (scenario) => {
  const report = reportFor(scenario)
  const key = cellKey(scenario, scenario === revoked ? 0 : 80)
  const check = report.delayProxy.selfTests[key]!
  for (const protocol of ['http', 'websocket'] as const) {
    for (const reading of [{ ...check[protocol], passed: false }, undefined]) {
      const selfTests = { ...report.delayProxy.selfTests, [key]: { ...check, [protocol]: reading } }
      expect(checkFirstPaintEligibility([{ ...report, delayProxy: { ...report.delayProxy, selfTests } }]).failures)
        .toEqual([`Result 1: ${key}: delay-proxy ${protocol} self-test must pass`])
    }
  }
  const { [key]: omitted, ...selfTests } = report.delayProxy.selfTests
  expect(checkFirstPaintEligibility([{ ...report, delayProxy: { ...report.delayProxy, selfTests } }]).failures).toEqual([
    `Result 1: ${key}: delay-proxy http self-test must pass`,
    `Result 1: ${key}: delay-proxy websocket self-test must pass`,
  ])
})

test.each([
  { scenario: confirmed, exposure: { exposureObserved: true } },
  { scenario: unconfirmed, exposure: { rowPaintedBeforeSubscribed: true } },
  { scenario: revoked, exposure: { rowPainted: true, rowPaintedBeforeSubscribed: false } },
])('reports exposure in an invalid $scenario run before count failures', ({ scenario, exposure }) => {
  const report = reportFor(scenario)
  const key = cellKey(scenario)
  const run = { ...report.rawCells[key]![0]!, valid: false, ...exposure }
  report.rawCells[key] = [run]
  report.summaries[0]!.validRuns = 0
  expect(checkFirstPaintEligibility([report])).toEqual({
    ok: false, failures: [`Result 1: ${scenario}: exposure_observed`],
  })
})

test('reports summary exposure when the raw cell is missing', () => {
  const report = reportFor(unconfirmed)
  report.summaries[0]!.exposureObserved = true
  expect(checkFirstPaintEligibility([{ ...report, rawCells: {} }]).failures).toEqual([
    `Result 1: ${unconfirmed}: exposure_observed`,
  ])
})

test.each(accessSwitchBackScenarios)('rejects missing and unrecognized arms for %s', (scenario) => {
  const { arm, ...report } = reportFor(scenario)
  const requirement = scenario === revoked ? 'the after arm' : 'the before or after arm'
  for (const invalidReport of [report, { ...report, arm: 'unknown' }]) {
    expect(checkFirstPaintEligibility([invalidReport])).toEqual({
      ok: false, failures: [`Result 1: ${scenario} requires ${requirement}`],
    })
  }
})

test('reports unconfirmed early paint even with a missing or unrecognized arm', () => {
  const { arm, ...report } = reportFor(unconfirmed)
  report.rawCells[cellKey(unconfirmed)]![0]!.rowPaintedBeforeSubscribed = true
  for (const invalidReport of [report, { ...report, arm: 'unknown' }]) {
    expect(checkFirstPaintEligibility([invalidReport])).toEqual({
      ok: false, failures: [`Result 1: ${unconfirmed}: exposure_observed`],
    })
  }
})

test.each(accessSwitchBackScenarios)('requires an explicit false summary exposure flag for %s', (scenario) => {
  const report = reportFor(scenario)
  const { exposureObserved, ...summary } = report.summaries[0]!
  for (const invalidSummary of [summary, { ...summary, exposureObserved: 'false' }]) {
    expect(checkFirstPaintEligibility([{ ...report, summaries: [invalidSummary, ...report.summaries.slice(1)] }]))
      .toEqual({ ok: false, failures: [`Result 1: ${cellKey(scenario)}: exposureObserved must be false`] })
  }
})

test.each([
  { scenario: confirmed, field: 'exposureObserved' },
  { scenario: unconfirmed, field: 'exposureObserved' },
  { scenario: revoked, field: 'exposureObserved' },
  { scenario: revoked, field: 'rowPainted' },
  { scenario: unconfirmed, field: 'rowPaintedBeforeSubscribed' },
] as const)('requires $field to be explicitly false in $scenario runs', ({ scenario, field }) => {
  const report = reportFor(scenario)
  const key = cellKey(scenario)
  const [original, ...otherRuns] = report.rawCells[key]!
  const { [field]: omitted, ...sample } = original!
  for (const invalidSample of [sample, { ...sample, [field]: 'false' }]) {
    const rawCells = { ...report.rawCells, [key]: [invalidSample, ...otherRuns] }
    expect(checkFirstPaintEligibility([{ ...report, rawCells }])).toEqual({
      ok: false, failures: [`Result 1: ${key}: raw run 1: ${field} must be false`],
    })
  }
})

test('allows early paint in the unconfirmed before arm', () => {
  const report = reportFor(unconfirmed)
  report.arm = 'before'
  report.rawCells[cellKey(unconfirmed)]![0]!.rowPaintedBeforeSubscribed = true
  expect(checkFirstPaintEligibility([report]).ok).toBe(true)
})

test.each(accessSwitchBackScenarios)('requires complete and valid raw runs for %s', (scenario) => {
  const report = reportFor(scenario)
  const key = cellKey(scenario)
  const runs = report.rawCells[key]!
  for (const rawCells of [undefined, { ...report.rawCells, [key]: runs.slice(0, 1) }]) {
    expect(checkFirstPaintEligibility([{ ...report, rawCells }]).failures).toContain(
      `Result 1: ${key}: raw cell count must match runs and runsPerCell`,
    )
  }
  for (const runsPerCell of [undefined, 3]) {
    expect(checkFirstPaintEligibility([{ ...report, runsPerCell }]).failures).toContain(
      `Result 1: ${key}: raw cell count must match runs and runsPerCell`,
    )
  }
  runs[0]!.valid = false
  expect(checkFirstPaintEligibility([report]).failures).toEqual([`Result 1: ${key}: raw run 1 must be valid`])
})

test.each([confirmed, unconfirmed])('requires finite firstRowMs for %s', (scenario) => {
  const report = reportFor(scenario)
  const key = cellKey(scenario)
  for (const firstRowMs of [Infinity, NaN, null]) {
    report.rawCells[key]![0]!.firstRowMs = firstRowMs
    expect(checkFirstPaintEligibility([report]).failures).toEqual([
      `Result 1: ${key}: raw run 1 requires finite firstRowMs`,
    ])
  }
})

test('requires sampled target frames for every revoked run', () => {
  const report = reportFor(revoked)
  const key = cellKey(revoked)
  report.rawCells[key]![0]!.targetFrames = 0
  expect(checkFirstPaintEligibility([report]).failures).toEqual([
    `Result 1: ${key}: raw run 1 requires sampled targetFrames`,
  ])
})

test('requires unavailable in every revoked run and the full summary count', () => {
  const report = reportFor(revoked)
  const key = cellKey(revoked)
  report.rawCells[key]![0]!.unavailableShown = false
  expect(checkFirstPaintEligibility([report]).failures).toEqual([
    `Result 1: ${key}: raw run 1 must show the unavailable state`,
  ])
  report.rawCells[key]![0]!.unavailableShown = true
  report.summaries[0]!.unavailableShownCount = 1
  expect(checkFirstPaintEligibility([report]).failures).toEqual([
    `Result 1: ${key}: unavailableShownCount must match runs`,
  ])
})

test('the gate imports only node: modules so runners can pin one file by hash', () => {
  const source = readFileSync(new URL('./first-paint-eligibility.ts', import.meta.url), 'utf8')
  const specifiers = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1])
  expect(specifiers.length).toBeGreaterThan(0)
  expect(specifiers.every((specifier) => specifier.startsWith('node:'))).toBe(true)
})
