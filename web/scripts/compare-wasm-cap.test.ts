import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { arms, compareCExtension, compareDirectory, compareFirstPaint, compareTiming } from './compare-wasm-cap.ts'
import type { CellSummary } from './first-paint-summary.ts'
import { validateCExtension } from './run-wasm-cap-comparison.ts'

const repeat = (value: number) => Array<number>(5).fill(value)
const times = { p50: 100, p90: 100, p95: 100, max: 100 }
const summaries = ['/', '/o/:org/c/:channel'].flatMap(pathLabel =>
  ['unthrottled', 'throttled'].flatMap(network =>
    ['cold', 'warm'].map(cache => ({ pathLabel, network, cache, runs: 5, fcpMs: times, timelineVisibleMs: times,
      wasmInitMs: { observed: 5, p50: 10, p95: 11 } }) as CellSummary)))

it('includes exactly +5% for both first-display metrics', () => {
  expect(compareTiming('fcpMs', repeat(100), repeat(105)).status).toBe('MET')
  expect(compareTiming('timelineVisibleMs', repeat(14.2), repeat(14.91)).status).toBe('MET')
  expect(compareTiming('timelineVisibleMs', repeat(100), repeat(105.01)).status).toBe('MISSED')
})

it('uses the 2 ms floor below 20 ms and the relative bound above it', () => {
  for (const [parent, limit] of [[0, 2], [10, 12], [19, 21], [20, 22], [31, 34.1], [27.3, 30.03], [50, 55]]) {
    expect(compareTiming('wasmInitMs', repeat(parent), repeat(limit)).status).toBe('MET')
    expect(compareTiming('wasmInitMs', repeat(parent), repeat(limit + 0.01)).status).toBe('MISSED')
  }
  expect(compareTiming('wasmInitMs', repeat(50), repeat(54)).status).toBe('MET')
})

it('distinguishes conclusive misses from noise, threshold overlap and missing evidence', () => {
  expect(compareTiming('fcpMs', repeat(100), repeat(106)).status).toBe('MISSED')
  expect(compareTiming('fcpMs', repeat(100), [100, 104, 108, 110, 115]).status).toBe('INCONCLUSIVE')
  expect(compareTiming('timelineVisibleMs', [100, 100, 100, 100, 120], repeat(110)).status).toBe('INCONCLUSIVE')
  expect(compareTiming('wasmInitMs', repeat(10), [10, 11, 13, 14, 15]).status).toBe('INCONCLUSIVE')
  expect(compareTiming('wasmInitMs', repeat(10), [11, 11, null, 11, 11]).status).toBe('INCONCLUSIVE')
})

it('scores p50 and p95 independently across the full matrix', () => {
  const arm = (cells = summaries) => repeat(0).map((_, index) => ({ id: index + 1, summaries: cells }))
  const [first, second, ...rest] = summaries
  const judged = compareFirstPaint({ P: arm(), C: arm([{ ...first, fcpMs: { ...times, p95: 106 } }, second, ...rest]),
    U: arm([first, { ...second, wasmInitMs: { ...second.wasmInitMs!, observed: 4 } }, ...rest]) })
  expect(judged).toHaveLength(16)
  expect(judged.find(row => row.arm === 'C' && row.status === 'MISSED')?.timings[0].percentiles.map(p => p.status))
    .toEqual(['MET', 'MISSED'])
  expect(judged.find(row => row.arm === 'U' && row.status === 'INCONCLUSIVE')?.timings[2].percentiles.map(p => p.status))
    .toEqual(['INCONCLUSIVE', 'INCONCLUSIVE'])
  expect(() => compareFirstPaint({ P: arm(), C: arm(rest), U: arm() })).toThrow('eight planned')
})

type Growth = { slope: number; pages: number }
const noGrowth = { slope: 0, pages: 0 }
const inheritedHold = { slope: 65, pages: 0 }

function receiveRound(arm: 'B' | 'W', round: number, growth: Growth = noGrowth) {
  const records = [
    { type: 'meta', arm, round, smoke: false },
    { type: 'step_summary', combinedP50: 5, combinedP95: 30, combinedP99: 60 },
    { type: 'sustained', p50: 1, p95: 2, p99: 3, finalQueue: 0, totalEvents: 6000, completedEvents: 6000, maxQueue: 0 },
    { type: 'max_rate_summary', maxSustainableRateMsgPerSec: 500 },
    ...['history_8x50', 'history_2x200', 'catchup_250', 'catchup_1000'].map(subCase =>
      ({ type: 'bulk_receipt', subCase, p50: 1, p95: 2 })),
    ...['stop', 'organization_unavailable'].flatMap(subCase => [1, 8, 16].map(channelsCount =>
      ({ type: 'teardown', subCase, channelsCount, unit: 'us', warmups: 30, repetitions: 100,
        samples: Array(100).fill(100), p50: 100, p95: 100 }))),
    { type: 'memory_summary', steadyMedianMiB: 18, peakMaxMiB: 46, wasmPeakKiB: 64, wasmPeakPages: 1,
      wasmPagesAddedPostWarmup: growth.pages, olsSlopeBytesPerMessage: growth.slope },
    { type: 'g3_integrity', passed: true, totalStepAssertions: 1, totalRunCompletionAssertions: 1 },
  ]
  return records.map(record => JSON.stringify({ ...record, values: 'prod' })).join('\n')
}

type DirectoryFixture = {
  rounds?: number
  incomplete?: 'C' | 'U'
  displayMiss?: 'C' | 'U'
  receive?: { P?: Growth; C?: Growth }
}

function compareFixture({ rounds = 5, incomplete, displayMiss, receive }: DirectoryFixture) {
  return withFixture({ rounds, incomplete, displayMiss, receive }, compareDirectory)
}

function withFixture<T>({ rounds = 5, incomplete, displayMiss, receive }: DirectoryFixture, check: (directory: string) => T) {
  const directory = mkdtempSync(join(tmpdir(), 'wasm-cap-compare-'))
  try {
    const [first, ...rest] = summaries
    for (const arm of arms) {
      const cell = { ...first }
      if (arm === incomplete) cell.wasmInitMs = { observed: 4, p50: 10, p95: 11 }
      if (arm === displayMiss) cell.fcpMs = { ...times, p95: 106 }
      for (let round = 1; round <= rounds; round++) {
        const path = join(directory, 'fp', arm, `round-${round}`)
        mkdirSync(path, { recursive: true })
        writeFileSync(join(path, 'results.json'), JSON.stringify({ summaries: [cell, ...rest] }))
      }
    }
    if (receive) for (const arm of ['P', 'C'] as const) {
      const path = join(directory, 'receive', arm)
      mkdirSync(path, { recursive: true })
      for (let round = 1; round <= 5; round++) {
        writeFileSync(join(path, `round-${round}-wasm.jsonl`), receiveRound(arm === 'P' ? 'B' : 'W', round, receive[arm]))
      }
    }
    return check(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

it('reports an inherited hold as inconclusive when C passes its own slope and page gates', () => {
  expect(compareFixture({ receive: { P: inheritedHold, C: { slope: 64, pages: 0 } } })).toMatchObject({
    receiveStatus: 'INCONCLUSIVE', C: 'INCONCLUSIVE', U: 'MET', overall: 'INCONCLUSIVE', extension: false,
  })
})

it.each([
  { gate: 'slope', slope: 65, pages: 0 },
  { gate: 'Wasm-page', slope: 64, pages: 1 },
])('blocks the extension on a C $gate miss despite an inherited hold', ({ slope, pages }) => {
  expect(compareFixture({ incomplete: 'U', receive: { P: inheritedHold, C: { slope, pages } } })).toMatchObject({
    receiveStatus: 'MISSED', C: 'MISSED', U: 'INCONCLUSIVE', overall: 'MISSED', extension: false,
  })
})

it('extends after round five when display is inconclusive and no gate is missed', () => {
  expect(compareFixture({ incomplete: 'U', receive: {} })).toMatchObject({
    receiveStatus: 'MET', C: 'MET', U: 'INCONCLUSIVE', overall: 'INCONCLUSIVE', extension: true,
  })
})

it('blocks the extension on a display miss even when another display result is inconclusive', () => {
  expect(compareFixture({ incomplete: 'C', displayMiss: 'U', receive: {} })).toMatchObject({
    receiveStatus: 'MET', C: 'INCONCLUSIVE', U: 'MISSED', overall: 'MISSED', extension: false,
  })
})

it('does not extend again after round nine even when display is still inconclusive', () => {
  expect(compareFixture({ rounds: 9, incomplete: 'U', receive: {} })).toMatchObject({
    receiveStatus: 'MET', C: 'MET', U: 'INCONCLUSIVE', overall: 'INCONCLUSIVE', extension: false,
  })
})

it('reports C as inconclusive when the receive directory is missing', () => {
  expect(compareFixture({})).toMatchObject({
    receive: null, receiveStatus: 'INCONCLUSIVE', C: 'INCONCLUSIVE', U: 'MET', overall: 'INCONCLUSIVE', extension: false,
  })
})

it('scores C with nine paired rounds and carries U and receive from round five', () => {
  withFixture({ displayMiss: 'U', receive: { P: inheritedHold } }, directory => {
    const initial = compareDirectory(directory)
    const initialPath = join(directory, 'comparison-round-5.json')
    writeFileSync(initialPath, JSON.stringify(initial))
    const saved = validateCExtension(directory)
    for (const arm of ['P', 'C']) {
      for (let number = 6; number <= 9; number++) {
        const path = join(directory, 'fp', arm, `round-${number}`)
        mkdirSync(path)
        writeFileSync(join(path, 'results.json'), JSON.stringify({ summaries }))
      }
    }

    const extended = compareCExtension(directory, saved)
    expect(extended).toMatchObject({
      C: 'INCONCLUSIVE', U: 'MISSED', overall: 'MISSED', extension: false, UFromRound: 5,
      receiveStatus: 'INCONCLUSIVE', receive: initial.receive,
      decision: 'C-only extension (maintainer, 2026-12-03)',
    })
    expect(extended.firstPaint.filter(row => row.arm === 'U'))
      .toEqual(saved.firstPaint.filter(row => row.arm === 'U'))
    expect(extended.firstPaint.filter(row => row.arm === 'C')).toHaveLength(8)
    expect(extended.firstPaint[0].timings[0].percentiles[0]).toMatchObject({ pairedDeltasPct: Array(9).fill(0) })
  })
})
