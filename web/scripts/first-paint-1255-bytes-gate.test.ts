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
const sourceShas = {
  before: '5a58456ff102c697705736a6afb32733ff639600',
  after: '4b6171da97ce1ac9e790abd6b3666db569b78f1f',
}

function results(arm: keyof typeof sourceShas, {
  rtts = [0, 80, 250],
  calls = () => [{ ...timeline }, { ...lookup }],
  invalidRun = () => false,
}: {
  rtts?: number[]
  calls?: (rttMs: number, run: number) => ScenarioApiCall[]
  invalidRun?: (rttMs: number, run: number) => boolean
} = {}) {
  const rawCells: Record<string, ChannelFirstVisitRunMetrics[]> = {}
  const summaries = rtts.map((rttMs) => {
    const label = `rtt-${rttMs}ms` as const
    const runs = [1, 2].map((run) => classifyChannelFirstVisitRun({
      run,
      targetChannelMatched: true,
      timelineVisibleMs: 40,
      timelinePaintedMs: 45,
      firstNamedRowMs: 60,
      apiCalls: calls(rttMs, run),
      failureReason: invalidRun(rttMs, run) ? 'timeout_30s' : null,
    }, { requireAuthorLookup: false }))
    rawCells[`channel-first-visit|${label}|warm`] = runs
    return summarizeChannelFirstVisitCell({ label, rttMs, cdp: null }, runs)
  })
  return {
    path: `${arm}/results.json`,
    report: { commit: '96f6fea1', sourceSha: sourceShas[arm], scenario: 'channel-first-visit', runsPerCell: 2, rawCells, summaries },
  }
}

test('passes complete reports with the same harness commit and different product revisions', () => {
  expect(check1255ByteCompleteness([results('before'), results('after')])).toEqual([])
})

test('passes RTT cells split across files without rttProfilesMs', () => {
  const before0 = results('before', { rtts: [0] })
  const before80And250 = { ...results('before', { rtts: [80, 250] }), path: 'before-80-250/results.json' }
  const after0And250 = results('after', { rtts: [0, 250] })
  const after80 = { ...results('after', { rtts: [80] }), path: 'after-80/results.json' }
  expect(check1255ByteCompleteness([after0And250, before0, after80, before80And250])).toEqual([])
})

test('refuses fewer than two results files', () => {
  for (const reports of [[], [results('before')]]) {
    expect(check1255ByteCompleteness(reports)).toEqual(['Supply results.json files for both arms.'])
  }
})

test('refuses a report without sourceSha', () => {
  const after = results('after')
  const { sourceSha, ...withoutSourceSha } = after.report
  expect(check1255ByteCompleteness([results('before'), { ...after, report: withoutSourceSha }])).toContain(
    'after/results.json: missing sourceSha (top-level sourceSha)',
  )
})

test('refuses a report from an unknown sourceSha', () => {
  const after = results('after')
  after.report.sourceSha = '96f6fea19abcdef0123456789abcdef0123456789'
  expect(check1255ByteCompleteness([results('before'), after])).toContain(
    'after/results.json: unknown sourceSha "96f6fea19abcdef0123456789abcdef0123456789" for #1255',
  )
})

test('refuses duplicate arm and RTT coverage even with both arms complete', () => {
  const duplicate = { ...results('before', { rtts: [80] }), path: 'before-repeat/results.json' }
  expect(check1255ByteCompleteness([results('before'), results('after'), duplicate])).toEqual([
    'before-repeat/results.json: channel-first-visit|rtt-80ms|warm: duplicate cell for before arm (5a58456f), already covered by before/results.json',
  ])
})

test('refuses reports covering only one arm', () => {
  const before0 = results('before', { rtts: [0] })
  const before80And250 = { ...results('before', { rtts: [80, 250] }), path: 'before-80-250/results.json' }
  expect(check1255ByteCompleteness([before0, before80And250])).toEqual([
    'after arm (4b6171da), channel-first-visit|rtt-0ms|warm: missing cell',
    'after arm (4b6171da), channel-first-visit|rtt-80ms|warm: missing cell',
    'after arm (4b6171da), channel-first-visit|rtt-250ms|warm: missing cell',
  ])
})

test('refuses partial RTT coverage without rttProfilesMs', () => {
  expect(check1255ByteCompleteness([results('before', { rtts: [250] }), results('after', { rtts: [0] })])).toEqual([
    'before arm (5a58456f), channel-first-visit|rtt-0ms|warm: missing cell',
    'before arm (5a58456f), channel-first-visit|rtt-80ms|warm: missing cell',
    'after arm (4b6171da), channel-first-visit|rtt-80ms|warm: missing cell',
    'after arm (4b6171da), channel-first-visit|rtt-250ms|warm: missing cell',
  ])
})

test.each([null, undefined])('refuses one missing Timeline size (%s) and nulls the affected cell percentiles', (missing) => {
  const before = results('before', {
    calls: (rttMs, run) => rttMs === 250 && run === 2
      ? [{ ...timeline, responseEncodedBodyBytes: missing }, lookup]
      : [timeline, lookup],
  })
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
  const after = results('after', {
    calls: (rttMs, run) => rttMs === 80 && run === 2 ? [timeline, lookup, unsizedLookup] : [timeline, lookup],
    invalidRun: (rttMs, run) => rttMs === 80 && run === 2,
  })
  expect(check1255ByteCompleteness([results('before'), after])).toContain(
    'after/results.json: channel-first-visit|rtt-80ms|warm: run 2, call 3 (POST /api/v1/orgs/{org}/message-authors): missing or invalid requestBodyBytes',
  )
})

test('refuses a lookup run count that counts multiple calls in a run', () => {
  const after = results('after', { calls: (_rttMs, run) => run === 1 ? [timeline, lookup, lookup] : [timeline] })
  after.report.summaries[0].apiBodyBytes.messageAuthors.runCount = 2
  expect(check1255ByteCompleteness([results('before'), after])).toContain(
    'after/results.json: channel-first-visit|rtt-0ms|warm: apiBodyBytes.messageAuthors.runCount must be 1 based on valid run call records',
  )
})

test('refuses a declared RTT cell missing from both raw runs and summaries', () => {
  const after = results('after', { rtts: [0, 80] })
  const declared = { ...after, report: { ...after.report, rttProfilesMs: [0, 80, 250] } }
  expect(check1255ByteCompleteness([results('before'), declared])).toEqual([
    'after arm (4b6171da), channel-first-visit|rtt-250ms|warm: missing cell',
  ])
})

test('refuses a cell with zero valid runs even when the byte summary agrees with the raw runs', () => {
  const after = results('after', { invalidRun: (rttMs) => rttMs === 80 })
  const { validRuns, apiBodyBytes } = after.report.summaries[1]
  expect(validRuns).toBe(0)
  expect(apiBodyBytes.timeline.responseEncodedBodyBytes).toBeNull()
  expect(apiBodyBytes.timelineAndAuthors.responseEncodedBodyBytes).toBeNull()
  expect(check1255ByteCompleteness([results('before'), after])).toEqual([
    'after/results.json: channel-first-visit|rtt-80ms|warm: expected at least one valid run',
  ])
})

test.each(['timeline', 'messageAuthors', 'timelineAndAuthors'] as const)(
  'refuses missing or stale missingRuns for %s', (endpoint) => {
    const after = results('after')
    const [cell, ...otherCells] = after.report.summaries
    const { missingRuns, ...sizes } = cell.apiBodyBytes[endpoint]
    const legacy = { ...after, report: { ...after.report, summaries: [
      { ...cell, apiBodyBytes: { ...cell.apiBodyBytes, [endpoint]: sizes } }, ...otherCells,
    ] } }
    const failure = `after/results.json: channel-first-visit|rtt-0ms|warm: apiBodyBytes.${endpoint}.missingRuns disagrees with valid run call records`
    expect(check1255ByteCompleteness([results('before'), legacy])).toEqual([failure])

    missingRuns.responseEncodedBodyBytes.runIndices = [2]
    expect(check1255ByteCompleteness([results('before'), after])).toEqual([failure])
  },
)

test('refuses runsPerCell that disagrees with the raw runs', () => {
  const after = results('after')
  after.report.runsPerCell = 3
  expect(check1255ByteCompleteness([results('before'), after])).toContain(
    'after/results.json: channel-first-visit|rtt-0ms|warm: runsPerCell disagrees with raw run count',
  )
})

test('refuses summary.runs that disagrees with the raw runs', () => {
  const after = results('after')
  after.report.summaries[0].runs = 3
  expect(check1255ByteCompleteness([results('before'), after])).toEqual([
    'after/results.json: channel-first-visit|rtt-0ms|warm: summary.runs disagrees with raw run count',
  ])
})

test('refuses summary.validRuns that disagrees with the raw runs', () => {
  const after = results('after')
  after.report.summaries[0].validRuns = 1
  expect(check1255ByteCompleteness([results('before'), after])).toEqual([
    'after/results.json: channel-first-visit|rtt-0ms|warm: summary.validRuns disagrees with raw runs',
  ])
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
  const before = results('before', { calls: () => [unsizedTimeline] })
  const legacy = { ...before, report: {
    ...before.report,
    summaries: before.report.summaries.map(({ apiBodyBytes, ...summary }) => summary),
  } }
  const failures = check1255ByteCompleteness([legacy, results('after')])
  expect(failures).toContain('before/results.json: channel-first-visit|rtt-0ms|warm: missing apiBodyBytes summary')
  expect(failures).toContain('before/results.json: channel-first-visit|rtt-0ms|warm: run 1: missing or invalid timelineAndAuthorsBodyBytes.requestBodyBytes')
})

test('accepts skipped lookups as zero contribution to per-run totals', () => {
  const after = results('after', { calls: () => [timeline] })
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
  const after = results('after', { calls: (rttMs, run) => rttMs === 80 && run === 1 ? [lookup] : [timeline] })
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
    const after = results('after', { calls: () => [timeline, { ...lookup, requestBodyBytes: null }] })
    writeFileSync(afterPath, JSON.stringify(after.report))
    const runGate = () => spawnSync(process.execPath, [script, beforePath, afterPath], { encoding: 'utf8' })
    const failed = runGate()
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain(`${afterPath}: channel-first-visit|rtt-0ms|warm:`)
    expect(failed.stderr).toContain('missing or invalid requestBodyBytes')

    writeFileSync(afterPath, JSON.stringify(results('after', { calls: () => [timeline] }).report))
    const passed = runGate()
    expect(passed.status).toBe(0)
    expect(passed.stdout).toContain('byte capture complete for 2 results files')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses a sourceSha that only shares an arm prefix', () => {
  const [before, after] = [results('before'), results('after')]
  after.report.sourceSha = `${sourceShas.after.slice(0, 8)}${'0'.repeat(32)}`
  expect(check1255ByteCompleteness([before, after])).toContain(
    `after/results.json: unknown sourceSha "${after.report.sourceSha}" for #1255`,
  )
})
