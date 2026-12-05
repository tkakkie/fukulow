import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { checkLoad, type Check } from './first-paint-1343-load.ts'
import { cellInvocations } from './first-paint-1343-cells.ts'
import { adoptionVerdict, verdict1343 } from './first-paint-1343-verdict.ts'
import { pins, startupPath, syntheticSample, timelinePath, writeResults } from './first-paint-1343-test-fixture.ts'

function fixture(t: TestContext, edit?: Parameters<typeof writeResults>[2]) {
  const directory = mkdtempSync(join(tmpdir(), 'fp1343-verdict-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeResults(directory, 'formal', edit)
  return directory
}

test('all primary criteria must pass to be an adoption candidate', t => {
  const report = verdict1343(fixture(t), pins.candidateSha)
  assert.ok(!('refused' in report))
  assert.equal(report.verdict, 'ADOPTION CANDIDATE')
  assert.ok(report.checks.every(check => check.status === 'PASS'))
  assert.deepEqual(report.settings, {
    requireAuthorLookup: false, warmupRuns: 12, scenarioWarmupRunsPerProfile: 12, runsPerCell: 10, requiredValidRunsPerCell: 10,
  })
  for (const cell of report.cells) {
    for (const arm of ['before', 'after'] as const) {
      assert.equal(cell[arm].recorded, report.settings.runsPerCell)
      assert.equal(cell[arm].valid, report.settings.requiredValidRunsPerCell)
    }
  }
  assert.deepEqual(report.cells[0].before.timingMs.authorLag, { count: 10, p50: 0, p95: 0 })
  const allPass: Check[] = report.checks
  assert.equal(adoptionVerdict(allPass), 'ADOPTION CANDIDATE')
  for (const [index, check] of allPass.entries()) {
    assert.equal(adoptionVerdict(allPass.with(index, { ...check, status: 'FAIL' })), 'NOT ADOPTED', check.id)
  }
  assert.equal(report.selectionRates.after.runs, 90)
  assert.equal(report.selectionRates.after.unknownRuns, 30)
  assert.equal(report.selectionRates.after.hitRate, 20 / 90)
})

test('all six named-row thresholds are inclusive and independently reject the next hundredth', t => {
  const directory = fixture(t)
  for (const rtt of [0, 80, 250]) {
    for (const percentile of [50, 95]) {
      const limit = rtt !== 0 && percentile === 50 ? 90 : 105
      for (const over of [0, 0.01]) {
        writeResults(directory, 'formal', ({ cell, arm }, _, samples) => {
          if (cell.rtt !== rtt || cell.lead !== 50 || cell.cancel || cell.control) return
          for (const sample of samples) {
            sample.firstNamedRowMs = arm === 'before' ? percentile === 50 && sample.run > 5 ? 120 : 100
              : percentile === 50 ? sample.run <= 5 ? limit + over : 110
                : sample.run === 10 ? limit + over : 90
          }
        })
        const report = verdict1343(directory, pins.candidateSha)
        assert.ok(!('refused' in report))
        const id = `rtt${rtt}-d50/named-row-p${percentile}`
        const failures = report.checks.filter(check => check.status === 'FAIL').map(check => check.id)
        assert.deepEqual(failures, over ? [id] : [], id)
        assert.equal(report.checks.find(check => check.id === id)?.status, over ? 'FAIL' : 'PASS')
      }
    }
  }
})

test('an ineligible primary cell is inconclusive and keeps all ten samples', t => {
  const directory = fixture(t, ({ directory }, result, samples) => {
    if (directory !== 'rtt80-d50-after') return
    samples[0].valid = false
    result.summaries[0].validRuns = 9
  })
  const report = verdict1343(directory, pins.candidateSha)
  assert.ok(!('refused' in report))
  assert.equal(report.verdict, 'INCONCLUSIVE')
  const cell = report.cells.find(cell => cell.id === 'rtt80-d50')!
  assert.equal(cell.after.recorded, 10)
  assert.equal(cell.after.valid, 9)
  assert.equal(cell.performance, null)
  assert.equal(cell.after.traffic.summary?.runs, 10)
})

test('reference ratios are informational and reference samples must still be valid', t => {
  const report = verdict1343(fixture(t, ({ directory }, result, samples) => {
    if (directory === 'rtt80-d100-after') for (const sample of samples) sample.firstNamedRowMs = 1_000
    if (directory === 'rtt250-d100-after') {
      samples[0].valid = false
      result.summaries[0].validRuns = 9
    }
  }), pins.candidateSha)
  assert.ok(!('refused' in report))
  assert.equal(report.verdict, 'INCONCLUSIVE')
  assert.deepEqual(report.cells.find(cell => cell.id === 'rtt80-d100')?.performance?.[0],
    { percentile: 50, ratio: 10, before: 100, after: 1_000, limit: null })
  assert.deepEqual(report.checks.filter(check => check.id.startsWith('rtt80-d100/')).map(check => [check.id, check.status]),
    [['rtt80-d100/validity', 'PASS']])
  assert.equal(report.checks.find(check => check.id === 'rtt250-d100/validity')?.status, 'INCONCLUSIVE')
})

test('formal verdict rejects strict author lookup settings even in reference cells', t => {
  const directory = fixture(t)
  for (const badArms of [['before'], ['after'], ['before', 'after']]) {
    writeResults(directory, 'formal', ({ cell, arm }, result) => {
      if (cell.id === 'rtt80-d100' && badArms.includes(arm)) result.scenarioOptions.requireAuthorLookup = true
    })
    const report = verdict1343(directory, pins.candidateSha)
    assert.ok(!('refused' in report))
    assert.equal(report.verdict, 'INCONCLUSIVE')
    const validity = report.checks.find(check => check.id === 'rtt80-d100/validity')
    assert.equal(validity?.status, 'INCONCLUSIVE')
    assert.equal(validity?.detail, badArms.map(arm =>
      `${arm}: Result 1: channel-first-visit prefetch requires requireAuthorLookup=false`).join('; '))
  }
})

test('formal verdict rejects reports that disagree with the runner sample plan', t => {
  const directory = fixture(t, ({ directory }, result, samples) => {
    if (directory === 'rtt0-d50-before') result.warmupRuns = 2
    if (directory === 'rtt0-d50-after') result.scenarioWarmupRunsPerProfile = 2
    if (directory === 'rtt80-d100-after') {
      samples.length = 2
      result.runsPerCell = 2
      result.summaries[0].runs = 2
      result.summaries[0].validRuns = 2
    }
  })
  const report = verdict1343(directory, pins.candidateSha)
  assert.ok(!('refused' in report))
  assert.equal(report.verdict, 'INCONCLUSIVE')
  const primary = report.checks.find(check => check.id === 'rtt0-d50/validity')
  assert.equal(primary?.status, 'INCONCLUSIVE')
  assert.equal(primary?.detail, 'before: Expected 10 recorded runs and 12 warm-ups; after: Expected 10 recorded runs and 12 warm-ups')
  const reference = report.checks.find(check => check.id === 'rtt80-d100/validity')
  assert.equal(reference?.status, 'INCONCLUSIVE')
  assert.match(reference.detail, /Expected 10\/10 valid recorded runs in order/)
})

test('missing telemetry is unverifiable rather than zero; a present refresh increase remains unattributed', t => {
  const report = verdict1343(fixture(t, ({ directory }, _, samples) => {
    if (directory === 'rtt0-d50-after') delete samples[0].prefetchEvidence
    if (directory === 'rtt80-d50-after') {
      const e = samples[0].prefetchEvidence!
      e.counts[startupPath].startup.started++
      e.requests++
    }
  }), pins.candidateSha)
  assert.ok(!('refused' in report))
  for (const id of ['rtt0-d50/load-evidence', 'rtt80-d50/path-request-increase']) {
    assert.equal(report.checks.find(check => check.id === id)?.status, 'UNVERIFIABLE')
  }
})

test('wrong CI assertion or after-arm SHA refuses scoring and the CLI writes both outputs', t => {
  const directory = fixture(t, ({ directory }, result) => {
    if (directory === 'rtt250-d100-after') result.sourceSha = pins.beforeSha
  })
  assert.match((verdict1343(directory, pins.beforeSha) as { refused: string }).refused, /--ci-green/)
  const result = spawnSync(process.execPath, [
    new URL('./first-paint-1343-verdict.ts', import.meta.url).pathname, directory, '--ci-green', pins.candidateSha,
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const json = JSON.parse(readFileSync(join(directory, 'verdict.json'), 'utf8'))
  assert.equal(json.verdict, 'INCONCLUSIVE')
  assert.match(json.refused, /after-arm sourceSha differs/)
  assert.match(readFileSync(join(directory, 'verdict.md'), 'utf8'), /Evaluation refused/)
})

function evidence(id: string) {
  const invocations = cellInvocations('formal').filter(invocation => invocation.cell.id === id)
  const before = invocations.find(invocation => invocation.arm === 'before')!
  const after = invocations.find(invocation => invocation.arm === 'after')!
  return { cell: before.cell, before: syntheticSample(before, 1).prefetchEvidence!, after: syntheticSample(after, 1).prefetchEvidence! }
}

test('target-page overlap, excess starts, and projection order are checked from the raw capture', () => {
  const { cell, before, after } = evidence('rtt80-d50')
  after.pages.push({ reason: 'invalidation recovery', started: 5, ended: 99, headers: 95, aborted: false })
  after.firstPages++
  after.projectionMs = after.subscribedMs! - 1
  after.counts[timelinePath].speculative.started++
  let checks = checkLoad(cell, [before], [after])
  assert.equal(checks.find(check => check.id === 'bootstrap-transport-overlap')?.status, 'FAIL')
  assert.equal(checks.find(check => check.id === 'added-selection-first-pages')?.status, 'FAIL')
  assert.equal(checks.find(check => check.id === 'speculative-projection-order')?.status, 'FAIL')
  assert.equal(checks.find(check => check.id === 'path-request-increase')?.status, 'FAIL')

  after.pages[1].ended = null
  checks = checkLoad(cell, [before], [after])
  assert.equal(checks.find(check => check.id === 'bootstrap-transport-overlap')?.status, 'UNVERIFIABLE')
  after.pages[1].started = after.pages[0].ended!
  checks = checkLoad(cell, [before], [after])
  assert.equal(checks.find(check => check.id === 'bootstrap-transport-overlap')?.status, 'PASS')
})

test('cancel bounds apply per run, with zero on fast, unknown and hover cases', () => {
  for (const [id, limit] of [
    ['rtt0-d50-move', 0], ['rtt80-d50-leave-unknown', 0], ['rtt80-d50-leave-hover', 0],
    ['rtt80-d50-move', 1], ['rtt250-d50-leave', 1],
  ] as const) {
    const { cell, before, after } = evidence(id)
    for (const extra of [0, 1]) {
      after.firstPages = limit + extra
      const checks = checkLoad(cell, [before], [after])
      assert.equal(checks.find(check => check.id === 'cancel-extra-gets')?.status, extra ? 'FAIL' : 'PASS', id)
    }
  }
  const { cell, before, after } = evidence('rtt250-d50-leave')
  after.qualified = 0
  after.fast = 1
  after.counts[timelinePath] = { speculative: { started: 1, completed: 0, aborted: 1, serverResponded: 0 } }
  const checks = checkLoad(cell, [before], [after])
  assert.equal(checks.find(check => check.id === 'cancel-extra-gets')?.status, 'FAIL')
  assert.equal(checks.find(check => check.id === 'disabled-gate-speculation')?.status, 'FAIL')
})
