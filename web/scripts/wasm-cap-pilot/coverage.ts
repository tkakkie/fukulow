import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { checkFirstPaintEligibility } from '../first-paint-eligibility.ts'
import type { RunMetrics } from '../first-paint-summary.ts'
import { writeRecord } from './artifacts.ts'
import { cells } from './plan.ts'
import type { Job } from './worker.ts'

type Row = {
  path: string; network: string; cache: string; treatment: string;
  metrics?: RunMetrics; trace?: { file?: string; dataLoss?: boolean; error?: string };
}

function readLines<T>(file: string): T[] {
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

function paintCoverage(dir: string, job: Job & { unit: Extract<Job['unit'], { kind: 'paint' }> }) {
  const rows = readLines<Row>(join(dir, 'navigations.jsonl'))
  const cache = readLines<{ ok: boolean }>(join(dir, 'cache.jsonl'))
  const rawCells: Record<string, (RunMetrics | undefined)[]> = {}
  const summaries = cells.flatMap(([pathLabel, network]) => ['cold', 'warm'].map(cache => {
    const key = `${pathLabel}|${network}|${cache}`
    const actual = rows.filter(row => row.treatment === 'main' && row.path === pathLabel && row.network === network && row.cache === cache)
    rawCells[key] = actual.map(row => row.metrics)
    return { pathLabel, network, cache, runs: job.unit.count }
  }))
  const trace = rows.filter(row => row.treatment === 'trace')
  const control = rows.filter(row => row.treatment === 'control')
  const main = rows.filter(row => row.treatment === 'main')
  return {
    main: main.length, expectedMain: job.unit.count * 8,
    timedOut: rows.filter(row => !row.metrics).length,
    missingWasmInit: rows.filter(row => !Number.isFinite(row.metrics?.wasmInitMs)).length,
    cachePairs: cache.length, cacheDefects: cache.filter(pair => !pair.ok).length,
    traced: trace.length, controls: control.length, expectedTraced: job.unit.traceOrder ? 2 : 0,
    completeTraces: trace.filter(row => row.trace?.file && row.trace.dataLoss === false).length,
    eligibility: checkFirstPaintEligibility([{ runsPerCell: job.unit.count, rawCells, summaries }]),
  }
}

export function writeCoverage(out: string, retained: string[]) {
  const rows = retained.flatMap(attempt => readdirSync(join(out, attempt)).sort().map(unit => {
    const dir = join(out, attempt, unit)
    const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')) as Job
    if (job.unit.kind === 'paint') {
      return { attempt, unit, ...paintCoverage(dir, { ...job, unit: job.unit }) }
    }
    const trials = readLines<{ warmup: boolean; elapsedUs: number }>(join(dir, 'trials.jsonl'))
    const measured = trials.filter(trial => !trial.warmup)
    return {
      attempt, unit, expectedTrials: job.unit.count, trials: measured.length,
      warmups: trials.length - measured.length, trace: job.unit.trace,
      nonFiniteTrials: measured.filter(trial => !Number.isFinite(trial.elapsedUs)).length,
    }
  }))
  writeRecord(join(out, 'coverage.json'), rows)
}
