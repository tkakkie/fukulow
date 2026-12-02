import { expect, it } from 'vitest'
import { compareFirstPaint, compareTiming } from './compare-wasm-cap.ts'
import type { CellSummary } from './first-paint-summary.ts'

const repeat = (value: number) => Array<number>(5).fill(value)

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
  const times = { p50: 100, p90: 100, p95: 100, max: 100 }
  const summaries = ['/', '/o/:org/c/:channel'].flatMap(pathLabel =>
    ['unthrottled', 'throttled'].flatMap(network =>
      ['cold', 'warm'].map(cache => ({ pathLabel, network, cache, runs: 5, fcpMs: times, timelineVisibleMs: times,
        wasmInitMs: { observed: 5, p50: 10, p95: 11 } }) as CellSummary)))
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
