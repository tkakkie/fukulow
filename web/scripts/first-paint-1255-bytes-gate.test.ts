import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { check1255ByteCompleteness } from './first-paint-1255-bytes-gate.ts'
import {
  classifyChannelFirstVisitRun,
  summarizeChannelFirstVisitCell,
  type ChannelFirstVisitRunMetrics,
  type ScenarioApiCall,
} from './first-paint-scenarios-summary.ts'

const timeline = {
  method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 1, duration: 38, status: 200,
  requestBodyBytes: 0, responseEncodedBodyBytes: 100, responseDecodedBodyBytes: 400,
}
const lookup = {
  method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 41, duration: 13, status: 200,
  requestBodyBytes: 10, responseEncodedBodyBytes: 25, responseDecodedBodyBytes: 80,
}

function results(sourceSha: string, calls?: (rttMs: number, run: number) => ScenarioApiCall[], invalid = false) {
  const rttProfilesMs = [0, 80, 250]
  const rawCells: Record<string, ChannelFirstVisitRunMetrics[]> = {}
  const summaries = rttProfilesMs.map((rttMs) => {
    const label = `rtt-${rttMs}ms` as const
    const runs = [1, 2].map((run) => classifyChannelFirstVisitRun({
      run,
      targetChannelMatched: true,
      timelineVisibleMs: 40,
      timelinePaintedMs: 45,
      firstNamedRowMs: 60,
      apiCalls: calls ? calls(rttMs, run) : [{ ...timeline }, { ...lookup }],
      failureReason: invalid && run === 2 ? 'timeout_30s' : null,
    }, { requireAuthorLookup: false }))
    rawCells[`channel-first-visit|${label}|warm`] = runs
    return summarizeChannelFirstVisitCell({ label, rttMs, cdp: null }, runs)
  })
  return {
    path: `${sourceSha}/results.json`,
    report: { commit: '96f6fea1', sourceSha, scenario: 'channel-first-visit', runsPerCell: 2, rttProfilesMs, rawCells, summaries },
  }
}

test('passes complete reports with the same harness commit and different product revisions', () => {
  expect(check1255ByteCompleteness([results('5a58456f'), results('4b6171da')])).toEqual([])
})

test.each([null, undefined])('refuses one missing Timeline size (%s) and nulls the affected cell percentiles', (missing) => {
  const before = results('before', (rttMs, run) => rttMs === 250 && run === 2
    ? [{ ...timeline, responseEncodedBodyBytes: missing }, lookup]
    : [timeline, lookup])
  const { apiBodyBytes } = before.report.summaries[2]
  for (const sizes of [apiBodyBytes.timeline, apiBodyBytes.timelineAndAuthors]) {
    expect(sizes.responseEncodedBodyBytes).toBeNull()
    expect(sizes.missingRuns.responseEncodedBodyBytes).toEqual({ count: 1, runIndices: [2] })
  }
  expect(check1255ByteCompleteness([before, results('after')])).toContain(
    'before/results.json: channel-first-visit|rtt-250ms|warm: run 2, call 1 (GET /api/v1/orgs/{org}/channels/{channel}/timeline): missing or invalid responseEncodedBodyBytes',
  )
})

test('refuses an unsized lookup even if another lookup in that run was sized and the run was invalid', () => {
  const { requestBodyBytes, responseEncodedBodyBytes, responseDecodedBodyBytes, ...unsizedLookup } = lookup
  const after = results('after', (rttMs, run) => rttMs === 80 && run === 2
    ? [timeline, lookup, unsizedLookup]
    : [timeline, lookup], true)
  expect(check1255ByteCompleteness([results('before'), after])).toContain(
    'after/results.json: channel-first-visit|rtt-80ms|warm: run 2, call 3 (POST /api/v1/orgs/{org}/message-authors): missing or invalid requestBodyBytes',
  )
})

test('refuses a lookup run count that counts multiple calls in a run', () => {
  const after = results('after', (_rttMs, run) => run === 1 ? [timeline, lookup, lookup] : [timeline])
  after.report.summaries[0].apiBodyBytes.messageAuthors.runCount = 2
  expect(check1255ByteCompleteness([results('before'), after])).toContain(
    'after/results.json: channel-first-visit|rtt-0ms|warm: apiBodyBytes.messageAuthors.runCount must be 1 based on valid run call records',
  )
})

test('refuses a declared RTT cell missing from both raw runs and summaries', () => {
  const after = results('after')
  delete after.report.rawCells['channel-first-visit|rtt-250ms|warm']
  after.report.summaries.pop()
  expect(check1255ByteCompleteness([results('before'), after])).toContain(
    'after/results.json: channel-first-visit|rtt-250ms|warm: missing cell',
  )
})

test('refuses mixed or missing harness commits', () => {
  const before = results('before')
  const after = results('after')
  after.report.commit = 'other-harness'
  expect(check1255ByteCompleteness([before, after])).toContain(
    'after/results.json: harness commit other-harness differs from 96f6fea1 in before/results.json',
  )
  const { commit, ...withoutCommit } = after.report
  expect(check1255ByteCompleteness([before, { ...after, report: withoutCommit }])).toContain(
    'after/results.json: missing harness commit (top-level commit)',
  )
})

test('refuses legacy reports without call sizes, per-run totals, or byte summaries', () => {
  const { requestBodyBytes, responseEncodedBodyBytes, responseDecodedBodyBytes, ...unsizedTimeline } = timeline
  const before = results('before', () => [unsizedTimeline])
  const legacy = { ...before, report: {
    ...before.report,
    summaries: before.report.summaries.map(({ apiBodyBytes, ...summary }) => summary),
  } }
  const failures = check1255ByteCompleteness([legacy, results('after')])
  expect(failures).toContain('before/results.json: channel-first-visit|rtt-0ms|warm: missing apiBodyBytes summary')
  expect(failures).toContain('before/results.json: channel-first-visit|rtt-0ms|warm: run 1: missing or invalid timelineAndAuthorsBodyBytes.requestBodyBytes')
})

test('accepts skipped lookups as zero contribution to per-run totals', () => {
  const after = results('after', () => [timeline])
  expect(after.report.summaries[0].apiBodyBytes).toMatchObject({
    messageAuthors: {
      runCount: 0,
      missingRuns: { responseDecodedBodyBytes: { count: 0, runIndices: [] } },
    },
    timelineAndAuthors: {
      requestBodyBytes: { p50: 0, p95: 0 },
      responseEncodedBodyBytes: { p50: 100, p95: 100 },
      responseDecodedBodyBytes: { p50: 400, p95: 400 },
    },
  })
  expect(check1255ByteCompleteness([results('before'), after])).toEqual([])
})

test('refuses missing or stale derived sizes and missing Timeline reads', () => {
  const after = results('after', (rttMs, run) => rttMs === 80 && run === 1 ? [lookup] : [timeline])
  const [run1, run2] = after.report.rawCells['channel-first-visit|rtt-0ms|warm']
  delete run1.timelineAndAuthorsBodyBytes?.requestBodyBytes
  if (run2.timelineAndAuthorsBodyBytes) run2.timelineAndAuthorsBodyBytes.responseDecodedBodyBytes = 0
  after.report.summaries[0].apiBodyBytes.timelineAndAuthors.responseDecodedBodyBytes = null
  const failures = check1255ByteCompleteness([results('before'), after])
  expect(failures).toEqual(expect.arrayContaining([
    'after/results.json: channel-first-visit|rtt-0ms|warm: run 1: missing or invalid timelineAndAuthorsBodyBytes.requestBodyBytes',
    'after/results.json: channel-first-visit|rtt-0ms|warm: run 2: timelineAndAuthorsBodyBytes.responseDecodedBodyBytes disagrees with call records',
    'after/results.json: channel-first-visit|rtt-0ms|warm: apiBodyBytes.timelineAndAuthors.responseDecodedBodyBytes disagrees with call records',
    'after/results.json: channel-first-visit|rtt-80ms|warm: run 1: missing Timeline read',
  ]))
})

test('CLI exits 1 with a reason for incomplete results and exits 0 for the complete pair', () => {
  const dir = mkdtempSync(join(tmpdir(), 'first-paint-1255-gate-'))
  try {
    const script = fileURLToPath(new URL('./first-paint-1255-bytes-gate.ts', import.meta.url))
    const beforePath = join(dir, 'before.json')
    const afterPath = join(dir, 'after.json')
    writeFileSync(beforePath, JSON.stringify(results('before').report))
    const after = results('after', () => [timeline, { ...lookup, requestBodyBytes: null }])
    writeFileSync(afterPath, JSON.stringify(after.report))
    const runGate = () => spawnSync(process.execPath, [script, beforePath, afterPath], { encoding: 'utf8' })
    const failed = runGate()
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain(`${afterPath}: channel-first-visit|rtt-0ms|warm:`)
    expect(failed.stderr).toContain('missing or invalid requestBodyBytes')

    writeFileSync(afterPath, JSON.stringify(results('after', () => [timeline]).report))
    const passed = runGate()
    expect(passed.status).toBe(0)
    expect(passed.stdout).toContain('byte capture complete for 2 results files')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
