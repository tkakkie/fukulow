import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { checkFirstPaintEligibility } from './first-paint-eligibility.ts'
import { classifyChannelFirstVisitRun } from './first-paint-scenarios-summary.ts'

function scenarioReport(scenario: string, overrides: Record<string, unknown> = {}) {
  return {
    scenario,
    rttProfilesMs: [0],
    summaries: [{ scenario, network: 'rtt-0ms', cache: 'warm', runs: 2, validRuns: 2, ...overrides }],
  }
}

const firstVisit = 'channel-first-visit'
const firstVisitKey = 'channel-first-visit|rtt-0ms|warm'
const capture = { valid: true, targetChannelMatched: true, timelineVisibleMs: 0, firstNamedRowMs: 12 }
const firstVisitReport = {
  ...scenarioReport(firstVisit),
  channelFirstVisitSetup: { file: 'load/hot-plans/channel-first-visit.sql' },
  runsPerCell: 2,
  rawCells: { [firstVisitKey]: [capture, capture] },
}
const loadKey = '/|unthrottled|cold'
function loadReportFor(networks: string[]) {
  const summaries = networks.flatMap((network) => ['/', '/o/:org/c/:channel'].flatMap((pathLabel) =>
    ['cold', 'warm'].map((cache) => ({ pathLabel, network, cache, runs: 1 }))))
  return {
    runsPerCell: 1,
    summaries,
    rawCells: Object.fromEntries(summaries.map(({ pathLabel, network, cache }) => [
      `${pathLabel}|${network}|${cache}`, [{ timelineVisibleMs: 10, timelinePaintedMs: 12 }],
    ])),
  }
}
const loadReport = loadReportFor(['unthrottled', 'throttled'])
const rehearsal = new URL('./fixtures/first-paint-1185-rehearsal.json', import.meta.url)

test('rejects an empty result list', () => {
  expect(checkFirstPaintEligibility([])).toEqual({ ok: false, failures: ['No rehearsal results supplied'] })
})

test('passes every known report shape, including summaries without a comparison status', () => {
  expect(checkFirstPaintEligibility([
    loadReport, scenarioReport('org-switch', { comparisonStatus: 'eligible' }),
    scenarioReport('switch-back', { comparisonStatus: 'eligible' }), firstVisitReport,
  ])).toEqual({ ok: true, failures: [] })
})

test.each(['org-switch', 'switch-back', firstVisit])('requires an RTT profile list for %s', (scenario) => {
  const report = scenario === firstVisit ? firstVisitReport : scenarioReport(scenario)
  const { rttProfilesMs, ...withoutProfiles } = report
  expect(checkFirstPaintEligibility([withoutProfiles]).failures).toEqual([
    expect.stringContaining(`${scenario} requires rttProfilesMs`),
  ])
})

test.each(['org-switch', 'switch-back', firstVisit])('rejects a dropped %s summary and raw cell', (scenario) => {
  const key = `${scenario}|rtt-80ms|warm`
  const report = {
    ...firstVisitReport,
    ...scenarioReport(scenario),
    rttProfilesMs: [0, 80],
    rawCells: { [`${scenario}|rtt-0ms|warm`]: [capture, capture] },
  }
  const complete = {
    ...report,
    summaries: [...report.summaries, { ...report.summaries[0], network: 'rtt-80ms' }],
    rawCells: { ...report.rawCells, [key]: [capture, capture] },
  }
  expect(checkFirstPaintEligibility([complete]).ok).toBe(true)
  expect(checkFirstPaintEligibility([report]).failures).toEqual([`Result 1: ${key}: missing summary`])
  expect(checkFirstPaintEligibility([{ ...complete, rttProfilesMs: [0] }]).failures).toEqual([
    `Result 1: ${key}: unexpected summary`,
  ])
})

test.each(['org-switch', 'switch-back'])('rejects a dropped %s summary with its raw cell intact', (scenario) => {
  const report = scenarioReport(scenario)
  const key = `${scenario}|rtt-100ms|warm`
  const result = checkFirstPaintEligibility([{
    ...report,
    runsPerCell: 2,
    rawCells: { [`${scenario}|rtt-0ms|warm`]: [{}, {}], [key]: [{}, {}] },
  }])
  expect(result).toEqual({ ok: false, failures: [`Result 1: ${key}: raw cell has no summary`] })
})

test.each(['org-switch', 'switch-back'])('rejects a %s raw count that differs from runsPerCell', (scenario) => {
  const key = `${scenario}|rtt-0ms|warm`
  const report = {
    ...scenarioReport(scenario),
    runsPerCell: 3,
    rawCells: { [key]: [{}, {}] },
  }
  expect(checkFirstPaintEligibility([{ ...report, runsPerCell: 2 }]).ok).toBe(true)
  expect(checkFirstPaintEligibility([report])).toEqual({
    ok: false,
    failures: [`Result 1: ${key}: raw cell count must match runs and runsPerCell`],
  })
})

test('rejects zero valid runs even with an eligible comparison status', () => {
  const result = checkFirstPaintEligibility([scenarioReport('switch-back', { validRuns: 0, comparisonStatus: 'eligible' })])
  expect(result.failures).toEqual([expect.stringContaining('expected all 2 runs valid, found 0')])
})

test('rejects a partially valid summary without comparisonStatus', () => {
  const report = { ...firstVisitReport, ...scenarioReport(firstVisit, { validRuns: 1 }) }
  expect(checkFirstPaintEligibility([report]).failures).toEqual([expect.stringContaining('expected all 2 runs valid, found 1')])
})

test.each(['INCONCLUSIVE', null, 'unknown'])('rejects comparisonStatus %s with all runs valid', (comparisonStatus) => {
  expect(checkFirstPaintEligibility([scenarioReport('switch-back', { comparisonStatus })]).ok).toBe(false)
})

test.each([
  { scenario: 'switch-back', summaries: [] },
  { scenario: 'switch-back' },
  scenarioReport('unknown'),
  scenarioReport('switch-back', { scenario: 'org-switch' }),
  scenarioReport('switch-back', { validRuns: undefined }),
  scenarioReport('switch-back', { runs: 0, validRuns: 0 }),
  { summaries: [{ runs: 2, validRuns: 2 }] },
])('rejects missing, unknown or invalid summary shapes %#', (report) => {
  expect(checkFirstPaintEligibility([report]).ok).toBe(false)
})

test('rejects all three 0/2 cells in the trimmed #1185 rehearsal', () => {
  const fixture = readFileSync(rehearsal, 'utf8')
  expect(fixture).not.toMatch(/\/Users\//)
  const result = checkFirstPaintEligibility([JSON.parse(fixture)])
  expect(result.ok).toBe(false)
  expect(result.failures.filter((message) => message.includes('expected all 2 runs valid, found 0'))).toHaveLength(3)
})

test('requires first-visit setup metadata, matching cell keys and complete raw counts', () => {
  const reports = [
    { ...firstVisitReport, channelFirstVisitSetup: undefined },
    { ...firstVisitReport, rawCells: { ...firstVisitReport.rawCells, extra: [capture, capture] } },
    { ...firstVisitReport, rawCells: { [firstVisitKey]: [capture] } },
  ]
  for (const report of reports) expect(checkFirstPaintEligibility([report]).ok).toBe(false)
})

test.each([
  { valid: false }, { targetChannelMatched: false }, { timelineVisibleMs: null }, { firstNamedRowMs: null },
])('rejects invalid first-visit captures even with a fully valid summary %j', (override) => {
  const report = { ...firstVisitReport, rawCells: { [firstVisitKey]: [capture, { ...capture, ...override }] } }
  expect(checkFirstPaintEligibility([report]).failures).toEqual([expect.stringContaining('raw run 2 has invalid capture data')])
})

test('prefetch arms accept named rows with or without an author lookup under the same setting', () => {
  const options = { requireAuthorLookup: false }
  const timeline = { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 0, duration: 5, status: 200 }
  const lookup = { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 6, duration: 4, status: 200 }
  const raw = { ...capture, run: 1, timelinePaintedMs: 10, apiCalls: [timeline] }
  const inline = classifyChannelFirstVisitRun(raw, options)
  const separate = classifyChannelFirstVisitRun({ ...raw, run: 2, apiCalls: [timeline, lookup] }, options)
  expect([inline, separate]).toMatchObject([{ valid: true, authorLag: 0 }, { valid: true, authorLag: 5 }])

  const reports = ['before', 'after'].map(arm => ({
    ...firstVisitReport, arm, scenarioOptions: { arm, ...options },
    rawCells: { [firstVisitKey]: [inline, separate] },
  }))
  expect(checkFirstPaintEligibility(reports).ok).toBe(true)
  for (const requireAuthorLookup of [true, undefined, 'false']) {
    const [before, after] = reports
    expect(checkFirstPaintEligibility([before, { ...after, scenarioOptions: { ...after.scenarioOptions, requireAuthorLookup } }]).failures)
      .toEqual(['Result 2: channel-first-visit prefetch requires requireAuthorLookup=false'])
  }

  const missingName = classifyChannelFirstVisitRun({ ...raw, firstNamedRowMs: null }, options)
  expect(missingName).toMatchObject({ valid: false, invalidReason: 'missing_first_named_row' })
  expect(checkFirstPaintEligibility([{ ...reports[0], rawCells: { [firstVisitKey]: [missingName, separate] } }]).ok).toBe(false)
})

test('requires complete load captures to establish the valid run count', () => {
  const incomplete = { ...loadReport, rawCells: { ...loadReport.rawCells, [loadKey]: [{ timelineVisibleMs: 10 }] } }
  expect(checkFirstPaintEligibility([incomplete]).ok).toBe(false)
  expect(checkFirstPaintEligibility([{ ...loadReport, rawCells: {} }]).ok).toBe(false)
})

test.each([
  { report: loadReport, network: 'throttled' },
  { report: { ...loadReportFor(['rtt-0ms', 'rtt-80ms']), rttProfilesMs: [0, 80] }, network: 'rtt-80ms' },
])('rejects a dropped load summary and raw cell for $network', ({ report, network }) => {
  const key = `/o/:org/c/:channel|${network}|warm`
  const { [key]: droppedCell, ...rawCells } = report.rawCells
  const summaries = report.summaries.filter((summary) => `${summary.pathLabel}|${summary.network}|${summary.cache}` !== key)
  expect(checkFirstPaintEligibility([report]).ok).toBe(true)
  expect(checkFirstPaintEligibility([{ ...report, summaries, rawCells }]).failures).toEqual([
    `Result 1: ${key}: missing summary`,
  ])
})

test('CLI succeeds only when every input file passes and identifies each rejected file', () => {
  const script = fileURLToPath(new URL('./first-paint-eligibility.ts', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'first-paint-eligibility-'))
  try {
    const passing = join(dir, 'passing.json')
    const malformed = join(dir, 'malformed.json')
    const missing = join(dir, 'missing.json')
    writeFileSync(passing, JSON.stringify(loadReport))
    writeFileSync(malformed, '{')
    const run = (...paths: string[]) => spawnSync(process.execPath, [script, ...paths], { encoding: 'utf8' })
    expect(run(passing, passing)).toMatchObject({ status: 0, stderr: '' })
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('Usage:') })
    const result = run(passing, fileURLToPath(rehearsal), malformed, missing)
    expect(result.status).toBe(1)
    for (const name of ['first-paint-1185-rehearsal.json', 'malformed.json', 'missing.json']) {
      expect(result.stderr).toContain(name)
    }
    expect(result.stderr).not.toContain('passing.json')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('accepts completed cancellation evidence without click metrics and rejects invalid cancel captures', () => {
  const stayed = { valid: true, cancelledFirstPageCalls: [{ outcome: 'aborted', inFlightAtCancel: true }] }
  const report = {
    ...firstVisitReport, arm: 'after', scenarioOptions: { arm: 'after', requireAuthorLookup: false, intentCancel: 'move', intentDelayMs: 50 },
    rawCells: { [firstVisitKey]: [stayed, stayed] },
  }
  expect(checkFirstPaintEligibility([report]).ok).toBe(true)
  for (const bad of [capture, { ...stayed, valid: false }, { ...stayed, cancelledFirstPageCalls: [{}] }]) {
    expect(checkFirstPaintEligibility([{ ...report, rawCells: { [firstVisitKey]: [stayed, bad] } }]).ok).toBe(false)
  }
})
