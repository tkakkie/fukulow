import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { checkFirstPaintEligibility } from './first-paint-eligibility.ts'

function scenarioReport(scenario: string, overrides: Record<string, unknown> = {}) {
  return { scenario, summaries: [{ scenario, network: 'rtt-0ms', cache: 'warm', runs: 2, validRuns: 2, ...overrides }] }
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
const loadReport = {
  runsPerCell: 1,
  summaries: [{ pathLabel: '/', network: 'unthrottled', cache: 'cold', runs: 1 }],
  rawCells: { [loadKey]: [{ timelineVisibleMs: 10, timelinePaintedMs: 12 }] },
}
const rehearsal = new URL('./fixtures/first-paint-1185-rehearsal.json', import.meta.url)

test('passes every known report shape, including summaries without a comparison status', () => {
  expect(checkFirstPaintEligibility([
    loadReport, scenarioReport('org-switch', { comparisonStatus: 'eligible' }),
    scenarioReport('switch-back', { comparisonStatus: 'eligible' }), firstVisitReport,
  ])).toEqual({ ok: true, failures: [] })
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

test('requires complete load captures to establish the valid run count', () => {
  const incomplete = { ...loadReport, rawCells: { [loadKey]: [{ timelineVisibleMs: 10 }] } }
  expect(checkFirstPaintEligibility([incomplete]).ok).toBe(false)
  expect(checkFirstPaintEligibility([{ ...loadReport, rawCells: {} }]).ok).toBe(false)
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
