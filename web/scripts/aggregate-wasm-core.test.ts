import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  aggregateDirectory,
  biasCorrectedBootstrapCI,
  evaluateMetric,
  nearestRank,
  olsSlope,
  parseAggregateOptions,
  type Arm,
} from './aggregate-wasm-core.ts'

describe('aggregate-wasm-core statistics (§3)', () => {
  it('computes nearest-rank p50, p95, p99 with index = ceil(q*N)-1', () => {
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    expect(nearestRank(ten, 50)).toBe(5)
    expect(nearestRank(ten, 95)).toBe(10)
    expect(nearestRank(ten, 99)).toBe(10)
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1)
    expect(nearestRank(hundred, 50)).toBe(50)
    expect(nearestRank(hundred, 95)).toBe(95)
    expect(nearestRank(hundred, 99)).toBe(99)
  })

  it('computes ordinary least-squares slope over post-warmup memory samples', () => {
    const xs = Array.from({ length: 16 }, (_, i) => 2500 + i * 500)
    const ys = xs.map((x) => 50_000_000 + 32 * x)
    expect(olsSlope(xs, ys)).toBeCloseTo(32, 6)
  })

  it('produces reproducible 95% bias-corrected percentile bootstrap CIs with seeded RNG', () => {
    const deltas = [2.0, 3.5, 4.0, 4.5, 8.0]
    const ci1 = biasCorrectedBootstrapCI(deltas, 10_000, 466)
    const ci2 = biasCorrectedBootstrapCI(deltas, 10_000, 466)
    expect(ci1).toEqual(ci2)
    expect(ci1.ciLowPct).toBeGreaterThanOrEqual(2.0)
    expect(ci1.ciHighPct).toBeLessThanOrEqual(8.0)
  })

  it('marks INCONCLUSIVE when baseline 5-round spread exceeds 10% and the spread floor', () => {
    const res = evaluateMetric(
      [100, 102, 105, 110, 120],
      [101, 103, 105, 110, 121],
      { thresholdPct: 10, minDetectableFloor: 2, baselineSpreadFloor: 5 },
      466,
    )
    expect(res.baselineNoisy).toBe(true)
    expect(res.status).toBe('INCONCLUSIVE')
  })

  it('marks INCONCLUSIVE when 95% bootstrap CI straddles +T% and absDiff exceeds min-detectable floor', () => {
    const res = evaluateMetric(
      [100, 100, 100, 100, 100],
      [104, 106, 108, 112, 115],
      { thresholdPct: 10, minDetectableFloor: 2, baselineSpreadFloor: 5 },
      466,
    )
    expect(res.straddlesThreshold).toBe(true)
    expect(res.status).toBe('INCONCLUSIVE')
  })

  it('marks MET within threshold and MISSED when CI is cleanly above threshold', () => {
    const met = evaluateMetric(
      [100, 101, 99, 100, 100],
      [103, 104, 102, 103, 104],
      { thresholdPct: 10, minDetectableFloor: 2, baselineSpreadFloor: 5 },
      466,
    )
    expect(met.status).toBe('MET')

    const missed = evaluateMetric(
      [100, 101, 99, 100, 100],
      [125, 126, 124, 125, 127],
      { thresholdPct: 10, minDetectableFloor: 2, baselineSpreadFloor: 5 },
      466,
    )
    expect(missed.status).toBe('MISSED')
  })

  it('marks a delta above the threshold MISSED even when the absolute difference is below the floor', () => {
    const res = evaluateMetric([1, 1, 1, 1, 1], [1.5, 1.5, 1.5, 1.5, 1.5], { thresholdPct: 10, minDetectableFloor: 2, baselineSpreadFloor: 5 }, 466)
    expect(res.status).toBe('MISSED')
  })
})

describe('aggregateDirectory input checks', () => {
  const steady = { B: [18.1, 18.2, 18.19, 18.3, 18.2], W: [18.3, 18.35, 18.37, 18.4, 18.31], R: [11.3, 11.47, 11.52, 11.49, 11.44] }
  const peak = { B: [46.3, 46.1, 46.5, 46.4, 46.2], W: [52.1, 52.4, 52.19, 52.3, 52.2], R: [42, 44.37, 45, 43, 44.4] }
  const round = (arm: Arm, n: number, omit?: string) => [
    { type: 'meta', arm, round: n, smoke: false },
    { type: 'step_summary', combinedP50: 5, combinedP95: 30, combinedP99: 60 },
    { type: 'sustained', p50: 1, p95: 2, p99: 3, finalQueue: 0 },
    { type: 'max_rate_summary', maxSustainableRateMsgPerSec: 8000 },
    ...['history_8x50', 'history_2x200', 'catchup_250', 'catchup_1000'].map((subCase) => ({ type: 'bulk_receipt', subCase, p50: 1, p95: 2 })),
    { type: 'memory_summary', steadyMedianMiB: steady[arm][n - 1], peakMaxMiB: peak[arm][n - 1], wasmPeakKiB: 0, wasmPeakPages: 0, wasmPagesAddedPostWarmup: 0, olsSlopeBytesPerMessage: 1 },
    { type: 'g3_integrity', passed: true, totalStepAssertions: 1, totalRunCompletionAssertions: 1 },
  ].filter((l) => l.type !== omit).map((l) => JSON.stringify(l)).join('\n')
  const withDir = (files: Record<string, string>, check: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'agg466-'))
    try {
      for (const [name, body] of Object.entries(files)) { mkdirSync(join(dir, name, '..'), { recursive: true }); writeFileSync(join(dir, name), body) }
      check(dir)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  const all = (omitFromW?: string, rounds = [1, 2, 3, 4, 5]) => Object.fromEntries(rounds.flatMap((n) =>
    (['B', 'W', 'R'] as const).map((arm) => [`round-${n}-${arm}.jsonl`, round(arm, n, arm === 'W' ? omitFromW : undefined)])))
  const tag = (jsonl: string, values: string) => jsonl.split('\n').map((l) => JSON.stringify({ ...JSON.parse(l), values })).join('\n')

  it('aggregates complete paired rounds', () => {
    withDir(all(), (dir) => expect(aggregateDirectory(dir).step.status).toBe('MET'))
  })
  it('rejects a round with a missing section instead of scoring it as 0 or passed', () => {
    withDir(all('memory_summary'), (dir) => expect(() => aggregateDirectory(dir)).toThrow(/missing memory_summary/))
    withDir(all('g3_integrity'), (dir) => expect(() => aggregateDirectory(dir)).toThrow(/missing g3_integrity/))
  })
  it('rejects a round count the plan does not use', () => {
    withDir(all(undefined, [1, 2]), (dir) => expect(() => aggregateDirectory(dir)).toThrow(/the plan needs 5 or 9/))
  })
  it('rejects a failed G3 integrity record', () => {
    const files = all(); files['round-1-W.jsonl'] = files['round-1-W.jsonl'].replace('"passed":true', '"passed":false')
    withDir(files, (dir) => expect(() => aggregateDirectory(dir)).toThrow(/G3 integrity did not pass/))
  })
  it('rejects arms that do not cover the same rounds', () => {
    const files = all(); delete files['round-2-R.jsonl']
    withDir(files, (dir) => expect(() => aggregateDirectory(dir)).toThrow(/R rounds/))
  })

  const steadyConfig = { thresholdPct: 10, minDetectableFloor: 0.5, baselineSpreadFloor: 0.5 }
  const peakConfig = { thresholdPct: 20, minDetectableFloor: 0.5, baselineSpreadFloor: 0.5 }

  it('keeps #487 memory verdicts and the B baseline when values tags are absent', () => {
    withDir(all(), (dir) => {
      const result = aggregateDirectory(dir)
      expect(result.values).toEqual({ B: 'test', W: 'test', R: 'ts-native' })
      expect(result.memoryBaselineArmUsed).toBe('B')
      expect(result.memory.steadyW).toEqual(evaluateMetric(steady.B, steady.W, steadyConfig, 506))
      expect(result.memory.peakW).toEqual(evaluateMetric(peak.B, peak.W, peakConfig, 508))
      expect(result.markdownTable).toContain('Status (steady/peak vs B)')
      expect(result.markdownTable).toMatch(/Steady memory .*baseline B.*\| MET \|/)
      expect(result.markdownTable).toMatch(/Peak memory .*baseline B.*\| MET \|/)
    })
  })

  it('uses evaluateMetric(R, W) for steady and peak only and still prints W vs B', () => {
    const files = all()
    for (const key of Object.keys(files)) if (!key.endsWith('-R.jsonl')) files[key] = tag(files[key], 'prod')
    withDir(files, (dir) => {
      const defaults = aggregateDirectory(dir)
      const result = aggregateDirectory(dir, { memoryBaseline: 'R' })
      const steadyVerdict = evaluateMetric(steady.R, steady.W, steadyConfig, 506)
      const peakVerdict = evaluateMetric(peak.R, peak.W, peakConfig, 508)
      expect(result.values).toEqual({ B: 'prod', W: 'prod', R: 'ts-native' })
      expect(result.memory.steadyW).toEqual(steadyVerdict)
      expect(result.memory.peakW).toEqual(peakVerdict)
      expect(result.step).toEqual(defaults.step)
      expect(result.sustained).toEqual(defaults.sustained)
      expect(result.bulk).toEqual(defaults.bulk)
      expect(result.maxSustainableRate).toEqual(defaults.maxSustainableRate)
      expect(result.memory.slopeStatus).toEqual(defaults.memory.slopeStatus)
      expect(result.markdownTable).toContain('Status (steady/peak vs R)')
      for (const [metric, verdict] of [['Steady', steadyVerdict], ['Peak', peakVerdict]] as const) {
        const row = result.markdownTable.split('\n').find((l) => l.startsWith(`| ${metric} memory`))!
        expect(row).toContain(`baseline R`)
        expect(row.split('|')[4]).toMatch(/vs R \/ .* vs B/)
        expect(row.match(/\b(?:MET|MISSED|INCONCLUSIVE)\b/g)).toEqual([verdict.status])
      }
      for (const metric of ['steady', 'peak'] as const) {
        expect(result.memory.wVsB![metric]).not.toHaveProperty('status')
        expect(result.memory.wVsB![metric].candidate.rounds).toHaveLength(5)
      }
      expect(JSON.stringify(result.memory.wVsB)).not.toMatch(/\b(?:MET|MISSED|INCONCLUSIVE)\b/)
      expect(result.memory.wMinusB).toEqual({
        steadyMiB: result.memory.wVsB!.steady.candidate.median - result.memory.wVsB!.steady.baseline.median,
        peakMiB: result.memory.wVsB!.peak.candidate.median - result.memory.wVsB!.peak.baseline.median,
      })
      expect(result.markdownTable).toMatch(/\| Steady memory .*vs B, W − B [+−]\d+\.\d\d MiB/)
      expect(result.markdownTable).toContain('cross-harness: R is the TS core at 117e75a1; JS-side drift since then is included')
    })
  })

  it('rejects the R memory baseline unless B and W used production values', () => {
    withDir(all(), (dir) => expect(() => aggregateDirectory(dir, { memoryBaseline: 'R' })).toThrow(/--memory-baseline R needs B and W measured with --values prod, not test/))
  })

  it('rejects values that do not fit the arm', () => {
    for (const [arm, bad] of [['R', 'prod'], ['R', 'test'], ['B', 'ts-native'], ['W', 'ts-native'], ['W', 'other']] as const) {
      const files = all()
      for (const key of Object.keys(files)) if (key.endsWith(`-${arm}.jsonl`)) files[key] = tag(files[key], bad)
      withDir(files, (dir) => expect(() => aggregateDirectory(dir)).toThrow(new RegExp(`values is invalid for ${arm}`)))
    }
  })

  it('rejects an unknown --memory-baseline', () => {
    expect(() => parseAggregateOptions(['dir', '--memory-baseline', 'W'])).toThrow(/--memory-baseline must be R or B/)
    expect(() => parseAggregateOptions(['dir', '--memory-baseline'])).toThrow(/--memory-baseline must be R or B/)
    expect(parseAggregateOptions(['dir'])).toEqual({ memoryBaseline: 'B', rehearsal: false, seed: undefined })
  })

  it('rejects differing values modes between B and W', () => {
    const files = all()
    for (const key of Object.keys(files)) if (key.endsWith('-W.jsonl')) files[key] = tag(files[key], 'prod')
    withDir(files, (dir) => expect(() => aggregateDirectory(dir)).toThrow(/values mismatch: B uses test, W uses prod/))
  })

  it('rejects mixed values within an arm across rounds or records', () => {
    const files = all()
    files['round-1-B.jsonl'] = tag(files['round-1-B.jsonl'], 'prod')
    withDir(files, (dir) => expect(() => aggregateDirectory(dir)).toThrow(/mixed values within arm B/))
    files['round-2-W.jsonl'] = files['round-2-W.jsonl'].replace('"combinedP50"', '"values":"prod","combinedP50"')
    withDir(files, (dir) => expect(() => aggregateDirectory(dir)).toThrow(/mixed values within arm W/))
  })

  it('prints every status as REHEARSAL for one matching round with first display', () => {
    const files = all(undefined, [1])
    files['round-1-W.jsonl'] = files['round-1-W.jsonl'].replace('"combinedP99":60', '"combinedP99":100')
    for (const key of ['round-1-B.jsonl', 'round-1-W.jsonl']) files[key] = tag(files[key], 'prod')
    for (const arm of ['B', 'W', 'R'] as const) {
      files[`fp/${arm}/round-1/results.json`] = JSON.stringify({ arm, round: 1, summaries: Array.from({ length: 8 }, (_, i) => ({
        pathLabel: `path${i}`, network: 'network', cache: 'cache', fcpMs: { p50: 20, p95: 25 }, timelineVisibleMs: { p50: 30, p95: 35 },
      })) })
    }
    withDir(files, (dir) => {
      const script = fileURLToPath(new URL('./aggregate-wasm-core.ts', import.meta.url))
      const report = execFileSync(process.execPath, [script, dir, '--rehearsal', '--memory-baseline', 'R'], { encoding: 'utf8' })
      expect(report.match(/\| REHEARSAL \|/g)).toHaveLength(15)
      expect(report).not.toMatch(/\b(?:MET|MISSED|INCONCLUSIVE|PASS|HOLD|INVESTIGATE)\b/)
      expect(report).toContain('Status (steady/peak vs R)')
    })
  })

  it('rejects one round without --rehearsal and multiple rounds with --rehearsal', () => {
    withDir(all(undefined, [1]), (dir) => expect(() => aggregateDirectory(dir)).toThrow(/1 rounds for B, the plan needs 5 or 9/))
    withDir(all(), (dir) => expect(() => aggregateDirectory(dir, { rehearsal: true })).toThrow(/5 rounds for B, the plan needs 1/))
  })

  it('still checks round labels and required records in rehearsal', () => {
    const files = all(undefined, [1])
    files['round-1-R.jsonl'] = round('R', 2)
    withDir(files, (dir) => expect(() => aggregateDirectory(dir, { rehearsal: true })).toThrow(/R rounds/))
    files['round-1-R.jsonl'] = round('R', 1, 'memory_summary')
    withDir(files, (dir) => expect(() => aggregateDirectory(dir, { rehearsal: true })).toThrow(/missing memory_summary/))
  })

  const twoArms = (rounds = 5) => Object.fromEntries(Array.from({ length: rounds }, (_, i) =>
    (['B', 'W'] as const).map(arm => {
      const records = round(arm, i % 5 + 1).split('\n').map(line => JSON.parse(line))
      Object.assign(records.find(l => l.type === 'meta'), { round: i + 1 })
      Object.assign(records.find(l => l.type === 'sustained'), { totalEvents: 6000, completedEvents: 6000, maxQueue: i + 2 })
      for (const subCase of ['stop', 'organization_unavailable']) for (const channelsCount of [1, 8, 16]) {
        let value = arm === 'W' ? 110 : 100
        if (subCase === 'stop' && channelsCount === 8 && arm === 'W') value = 125
        if (subCase === 'stop' && channelsCount === 16 && arm === 'B') value = [90, 95, 100, 105, 110][i % 5]
        if (subCase === 'organization_unavailable' && channelsCount === 16 && arm === 'W') value = [103, 105, 108, 113, 116][i % 5]
        records.push({ type: 'teardown', subCase, channelsCount, unit: 'us', warmups: 30, repetitions: 100,
          samples: Array(100).fill(value), p50: value, p95: value })
      }
      return [`round-${i + 1}-${arm}.jsonl`, tag(records.map(l => JSON.stringify(l)).join('\n'), 'prod')]
    })).flat())

  it('scores every teardown percentile on paired B/W rounds with the step floors', () => {
    const options = parseAggregateOptions(['dir', '--two-arm'])
    expect(options.twoArm).toBe(true)
    withDir(twoArms(), dir => {
      const result = aggregateDirectory(dir, options)
      expect(result.roundsCount).toEqual({ B: 5, W: 5 })
      expect(result.values).toEqual({ B: 'prod', W: 'prod' })
      expect(result.step).not.toHaveProperty('R')
      expect(result.step.status).toBe('MET')
      expect(result.sustained).toMatchObject({ peakQueue: { B: 6, W: 6 } })
      const cells = result.teardown!.W
      expect(Object.keys(cells)).toEqual(['stop/1', 'stop/8', 'stop/16', 'organization_unavailable/1', 'organization_unavailable/8', 'organization_unavailable/16'])
      expect(cells['stop/1'].p50.status).toBe('MET')
      expect(cells['stop/8'].p95.status).toBe('MISSED')
      expect(cells['stop/16'].p50).toMatchObject({ status: 'INCONCLUSIVE', baselineNoisy: true })
      const straddles = cells['organization_unavailable/16'].p95
      expect(straddles).toMatchObject({ status: 'INCONCLUSIVE', baselineNoisy: false, straddlesThreshold: true })
      expect(straddles.pairedDeltasPct.map(p => Math.round(p))).toEqual([3, 5, 8, 13, 16])
      expect(result.teardown!.status).toBe('MISSED')
      expect(result.markdownTable.match(/\| Teardown \(µs\)/g)).toHaveLength(12)
      expect(result.markdownTable).toContain('W (candidate)')
      expect(result.markdownTable).not.toContain('R (`ts`)')
    })
  })

  it('accepts the single extension to nine paired rounds', () => {
    withDir(twoArms(9), dir => {
      const result = aggregateDirectory(dir, { twoArm: true })
      expect(result.roundsCount).toEqual({ B: 9, W: 9 })
      expect(result.teardown!.W['stop/1'].p95.pairedDeltasPct).toHaveLength(9)
    })
    withDir(twoArms(10), dir => expect(() => aggregateDirectory(dir, { twoArm: true })).toThrow(/the plan needs 5 or 9/))
  })

  it('rejects unmatched arms and missing or duplicate teardown cells', () => {
    const files = twoArms()
    const key = 'round-5-W.jsonl'
    const original = files[key]
    files[key] = original.replace('"round":5', '"round":6')
    withDir(files, dir => expect(() => aggregateDirectory(dir, { twoArm: true })).toThrow(/W rounds/))
    const lines = original.split('\n')
    files[key] = lines.slice(0, -1).join('\n')
    withDir(files, dir => expect(() => aggregateDirectory(dir, { twoArm: true })).toThrow(/expected one teardown organization_unavailable\/16, got 0/))
    files[key] = [...lines, lines.at(-1)].join('\n')
    withDir(files, dir => expect(() => aggregateDirectory(dir, { twoArm: true })).toThrow(/expected one teardown organization_unavailable\/16, got 2/))
    files[key] = original
    files['round-5-R.jsonl'] = round('R', 5)
    withDir(files, dir => expect(() => aggregateDirectory(dir, { twoArm: true })).toThrow(/only accepts B \(parent\) and W \(candidate\)/))
  })

  it('holds inherited growth and fails incomplete sustained receipt in two-arm mode', () => {
    const files = twoArms()
    for (const key of Object.keys(files)) if (key.endsWith('-B.jsonl')) {
      files[key] = files[key].replace('"olsSlopeBytesPerMessage":1', '"olsSlopeBytesPerMessage":65')
    }
    files['round-1-W.jsonl'] = files['round-1-W.jsonl'].replace('"completedEvents":6000', '"completedEvents":5999')
    withDir(files, dir => {
      const result = aggregateDirectory(dir, { twoArm: true })
      expect(result.sustained.status).toBe('MISSED')
      expect(result.memory).toMatchObject({ slopeStatus: 'HOLD', inheritedSlopeHold: true })
    })
  })
})
