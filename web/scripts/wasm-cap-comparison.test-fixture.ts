import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { arms } from './compare-wasm-cap.ts'
import type { CellSummary } from './first-paint-summary.ts'

export const times = { p50: 100, p90: 100, p95: 100, max: 100 }
export const summaries = ['/', '/o/:org/c/:channel'].flatMap(pathLabel =>
  ['unthrottled', 'throttled'].flatMap(network =>
    ['cold', 'warm'].map(cache => ({ pathLabel, network, cache, runs: 5, fcpMs: times, timelineVisibleMs: times,
      wasmInitMs: { observed: 5, p50: 10, p95: 11 } }) as CellSummary)))

type Growth = { slope: number; pages: number }
const noGrowth = { slope: 0, pages: 0 }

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

export type DirectoryFixture = {
  rounds?: number
  incomplete?: 'C' | 'U'
  displayMiss?: 'C' | 'U'
  cFcpP95?: number[]
  receive?: { P?: Growth; C?: Growth }
}

export function withComparisonFixture<T>({ rounds = 5, incomplete, displayMiss, cFcpP95, receive }: DirectoryFixture, check: (directory: string) => T) {
  const directory = mkdtempSync(join(tmpdir(), 'wasm-cap-compare-'))
  try {
    const [first, ...rest] = summaries
    for (const arm of arms) {
      for (let round = 1; round <= rounds; round++) {
        const cell = { ...first }
        if (arm === incomplete) cell.wasmInitMs = { observed: 4, p50: 10, p95: 11 }
        const p95 = arm === displayMiss ? 106 : arm === 'C' ? cFcpP95?.[round - 1] : undefined
        if (p95 !== undefined) cell.fcpMs = { ...times, p95 }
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
