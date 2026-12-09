// Usage: node web/scripts/compare-wasm-cap.ts <run directory>
// First-paint input: <run directory>/fp/{P,C,U}/round-N/results.json
// Optional receive input: <run directory>/receive/{P,C}/round-N-wasm.jsonl
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { aggregateDirectory, biasCorrectedBootstrapCI, evaluateMetric } from './aggregate-wasm-core.ts'
import type { CellSummary } from './first-paint-summary.ts'
import { medianOf } from './measure-stats.ts'

export const arms = ['P', 'C', 'U'] as const
export const initialRounds = 5
export const extendedRounds = 9
export const navigationsPerCell = 5
const paths = ['/', '/o/:org/c/:channel'] as const
const networks = ['unthrottled', 'throttled'] as const
const caches = ['cold', 'warm'] as const
const cells = paths.flatMap(path => networks.flatMap(network => caches.map(cache => [path, network, cache].join('|'))))
const metrics = ['fcpMs', 'timelineVisibleMs', 'wasmInitMs'] as const
type Metric = typeof metrics[number]
type Status = 'MET' | 'MISSED' | 'INCONCLUSIVE'
type Round = { id: number; summaries: CellSummary[] }
const firstDisplayRule = { thresholdPct: 5, minDetectableFloor: 1, baselineSpreadFloor: 1 }
const combine = (statuses: Status[]): Status =>
  statuses.includes('MISSED') ? 'MISSED' : statuses.includes('INCONCLUSIVE') ? 'INCONCLUSIVE' : 'MET'

export function compareTiming(metric: Metric, parent: Array<number | null>, arm: Array<number | null>, seed = 466) {
  const init = metric === 'wasmInitMs'
  const valid = (value: number | null): value is number =>
    typeof value === 'number' && Number.isFinite(value) && (init ? value >= 0 : value > 0)
  if (!parent.length || parent.length !== arm.length || !parent.every(valid) || !arm.every(valid)) {
    return { status: 'INCONCLUSIVE' as const, reason: 'Missing or invalid paired timings' }
  }
  const reference = evaluateMetric(parent, arm, firstDisplayRule, seed)
  if (!init) {
    const pairedDeltasPct = reference.pairedDeltasPct.map((delta, index) => {
      // The harness records hundredths of a millisecond. Preserve decimal equality at +5%.
      const p = Math.round(parent[index] * 100)
      const c = Math.round(arm[index] * 100)
      return parent[index] === p / 100 && arm[index] === c / 100 && 100 * c === 105 * p ? 5 : delta
    })
    if (pairedDeltasPct.every((delta, index) => delta === reference.pairedDeltasPct[index])) return reference
    const ci = biasCorrectedBootstrapCI(pairedDeltasPct, 10_000, seed)
    const medianDeltaPct = medianOf(pairedDeltasPct)
    const straddlesThreshold = ci.ciLowPct <= 5 && ci.ciHighPct > 5 && reference.absDiff > firstDisplayRule.minDetectableFloor
    const status: Status = reference.baselineNoisy || straddlesThreshold ? 'INCONCLUSIVE' : medianDeltaPct <= 5 ? 'MET' : 'MISSED'
    return { ...reference, pairedDeltasPct, medianDeltaPct, ci, straddlesThreshold, status }
  }

  const allowanceMs = parent.map(p => Math.max(0.10 * p, 2))
  const deltaMs = parent.map((p, index) => arm[index] - p)
  // Preserve equality at the recorded hundredth-millisecond precision.
  const margins = parent.map((p, index) => {
    const actual = arm[index]
    const parentHundredths = Math.round(p * 100)
    const actualHundredths = Math.round(actual * 100)
    if (p === parentHundredths / 100 && actual === actualHundredths / 100) {
      return (10 * (actualHundredths - parentHundredths) - Math.max(parentHundredths, 2000)) / 1000
    }
    return actual - (p + allowanceMs[index])
  })
  const ci = biasCorrectedBootstrapCI(margins, 10_000, seed)
  const marginMs = medianOf(margins)
  const straddles = ci.ciLowPct <= 0 && ci.ciHighPct > 0 && reference.absDiff > firstDisplayRule.minDetectableFloor
  const status: Status = reference.baselineNoisy || straddles ? 'INCONCLUSIVE' : marginMs <= 0 ? 'MET' : 'MISSED'
  return {
    status, parentMs: reference.baseline, armMs: reference.candidate, deltaMs, allowanceMs, marginMs,
    marginCiMs: { low: ci.ciLowPct, high: ci.ciHighPct }, baselineNoisy: reference.baselineNoisy,
  }
}

export function compareFirstPaint(data: { P: Round[]; C: Round[]; U?: Round[] }) {
  const rounds = data.P.map(round => round.id)
  if (!([initialRounds, extendedRounds] as number[]).includes(rounds.length) ||
      !rounds.every((round, index) => round === index + 1)) throw new Error('Expected rounds 1–5 or 1–9')
  function index(arm: typeof arms[number], armRounds: Round[]) {
    if (armRounds.map(round => round.id).join() !== rounds.join()) throw new Error(`${arm}: unpaired rounds`)
    return armRounds.map(({ id, summaries }) => {
      const byCell = new Map(summaries.map(cell => [[cell.pathLabel, cell.network, cell.cache].join('|'), cell]))
      if (summaries.length !== cells.length || !cells.every(cell => byCell.has(cell))) {
        throw new Error(`${arm} round ${id}: expected exactly the eight planned first-paint cells`)
      }
      if (summaries.some(cell => cell.runs !== navigationsPerCell)) {
        throw new Error(`${arm} round ${id}: expected ${navigationsPerCell} navigations per cell`)
      }
      return byCell
    })
  }
  const parent = index('P', data.P)
  const candidates = [{ arm: 'C' as const, indexed: index('C', data.C) },
    ...(data.U ? [{ arm: 'U' as const, indexed: index('U', data.U) }] : [])]
  return candidates.flatMap(({ arm, indexed }) => cells.map((cell, ci) => {
    const timings = metrics.map((metric, mi) => {
      const percentiles = (['p50', 'p95'] as const).map((percentile, pi) => {
        function values(rounds: typeof parent) {
          return rounds.map(round => {
            const summary = round.get(cell)!
            if (metric === 'wasmInitMs' && summary.wasmInitMs?.observed !== summary.runs) return null
            return summary[metric]?.[percentile] ?? null
          })
        }
        return {
          percentile, ...compareTiming(metric, values(parent), values(indexed), 466 + 100 + ci * 8 + mi * 2 + pi),
        }
      })
      return { metric, percentiles, status: combine(percentiles.map(result => result.status)) }
    })
    return { arm, cell, timings, status: combine(timings.map(result => result.status)) }
  }))
}

function readRounds(directory: string, arm: typeof arms[number]): Round[] {
  const root = join(directory, 'fp', arm)
  return readdirSync(root).filter(file => /^round-\d+$/.test(file)).map(file => {
    const data = JSON.parse(readFileSync(join(root, file, 'results.json'), 'utf8'))
    return { id: Number(file.slice('round-'.length)), summaries: data.summaries }
  }).sort((a, b) => a.id - b.id)
}

export function compareDirectory(directory: string) {
  const data = { P: readRounds(directory, 'P'), C: readRounds(directory, 'C'), U: readRounds(directory, 'U') }
  const firstPaint = compareFirstPaint(data)
  const receiveDir = join(directory, 'receive')
  const receive = existsSync(receiveDir) ? aggregateDirectory(receiveDir, { twoArm: true }) : null
  if (receive && receive.roundsCount.B !== initialRounds) throw new Error('Receive path requires exactly five rounds')
  const memory = receive?.memory
  const inheritedSlopeHold = memory && 'inheritedSlopeHold' in memory && memory.inheritedSlopeHold
  const candidateSlopeMiss = memory && (memory.slopeW.median > 64 || memory.wasmPagesAddedMax > 0)
  const receiveStatus = receive
    ? combine([receive.step.status, receive.sustained.status, receive.maxSustainableRate.status, receive.bulk.status,
      receive.teardown?.status, receive.memory.steadyW.status, receive.memory.peakW.status,
      candidateSlopeMiss ? 'MISSED' : inheritedSlopeHold ? 'INCONCLUSIVE' : receive.memory.slopeStatus === 'PASS' ? 'MET' : 'MISSED',
      receive.g3AllPassed ? 'MET' : 'MISSED']
      .map(status => status === 'MET' || status === 'MISSED' ? status : 'INCONCLUSIVE'))
    : 'INCONCLUSIVE'
  const displayStatus = (arm: 'C' | 'U') => combine(firstPaint.filter(row => row.arm === arm).map(row => row.status))
  const C = combine([displayStatus('C'), receiveStatus])
  const U = displayStatus('U')
  const overall = combine([C, U])
  const display = combine([displayStatus('C'), U])
  // The registered first-display extension is taken once, when there is an
  // inconclusive timing without a confirmed miss. Receive runs stay at five.
  const extension = data.P.length === initialRounds && display === 'INCONCLUSIVE' && overall !== 'MISSED'
  return { C, U, overall, extension, firstPaint, receiveStatus, receive }
}

export function compareCExtension(directory: string, initial: ReturnType<typeof compareDirectory>) {
  const parent = readRounds(directory, 'P')
  if (parent.length !== extendedRounds) throw new Error('C extension requires nine P/C rounds')
  const display = compareFirstPaint({ P: parent, C: readRounds(directory, 'C') })
  const C = combine([combine(display.map(row => row.status)), initial.receiveStatus])
  return {
    ...initial,
    C,
    overall: combine([C, initial.U]),
    extension: false,
    firstPaint: [...display, ...initial.firstPaint.filter(row => row.arm === 'U')],
    UFromRound: initialRounds,
    decision: 'C-only extension (maintainer, 2026-12-03)',
  }
}

if (import.meta.main) {
  const [directory, extra] = process.argv.slice(2)
  if (!directory || extra) throw new Error('Usage: compare-wasm-cap.ts <run directory>')
  console.log(JSON.stringify(compareDirectory(directory), null, 2))
}
