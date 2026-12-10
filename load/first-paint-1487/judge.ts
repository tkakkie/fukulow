import { nearestRank } from '../harness-core/nearest-rank.ts'
import type { Position } from '../../web/scripts/first-paint-1487-position.ts'
import { arms, cells, samples, schedule, type Arm, type Mode } from './plan.ts'

export type Reading = Position & { order: string }
export type Pair = { round: number; cell: string; pair: number; readings: Record<Arm, Reading> }

const sorted = (values: number[]) => [...values].sort((a, b) => a - b)
function median(values: number[]) {
  const order = sorted(values)
  return order.length ? (order[Math.floor((order.length - 1) / 2)] + order[Math.floor(order.length / 2)]) / 2 : null
}
function percentiles(values: (number | null)[]) {
  const observed = sorted(values.filter((value): value is number => value !== null))
  return { observed: observed.length, censored: values.length - observed.length,
    p50: nearestRank(observed, .50) ?? null, p95: nearestRank(observed, .95) ?? null }
}
function counts(values: string[]) {
  return Object.fromEntries([...new Set(values)].map(value => [value, values.filter(item => item === value).length]))
}
function validPosition({ firstRowMs, correctPositionMs, opening }: Position) {
  const endpoint = (value: number | null) => value === null || (Number.isFinite(value) && value >= 0 && value <= 20_000)
  return endpoint(firstRowMs) && endpoint(correctPositionMs) &&
    (firstRowMs === null ? opening === null && correctPositionMs === null : ['correct', 'bottom', 'other'].includes(opening ?? '')) &&
    (correctPositionMs === null ? opening !== 'correct' : firstRowMs !== null && correctPositionMs >= firstRowMs &&
      (opening === 'correct') === (correctPositionMs === firstRowMs))
}

export function judge(mode: Mode, pairs: Pair[]) {
  const rounds = schedule(mode)
  const keys = new Set(rounds.flatMap(({ round }) => cells.flatMap(cell =>
    Array.from({ length: samples }, (_, pair) => JSON.stringify([round, cell.id, pair])))))
  for (const { round, cell, pair, readings } of pairs) {
    if (!keys.delete(JSON.stringify([round, cell, pair])) || !arms.every(arm => readings[arm] && validPosition(readings[arm]) &&
        ['list-first', 'timeline-first', 'tie', 'unobserved'].includes(readings[arm].order))) {
      throw new Error('Invalid or duplicate paired input')
    }
  }
  if (keys.size) throw new Error('Incomplete paired input')

  const report = cells.map(({ id, bound }) => {
    const local = pairs.filter(({ cell }) => cell === id)
    const byArm = Object.fromEntries(arms.map(arm => {
      const values = local.map(({ readings }) => readings[arm])
      return [arm, {
        firstMessageMs: percentiles(values.map(({ firstRowMs }) => firstRowMs)),
        correctPositionMs: percentiles(values.map(({ correctPositionMs }) => correctPositionMs)),
        openings: counts(values.map(({ opening }) => opening ?? 'censored')),
        responseOrders: counts(values.map(({ order }) => order)),
      }]
    }))
    const differences = local.map(({ round, pair, readings: { parent, fix } }) => ({
      round, pair, firstMessageMs: diff(parent.firstRowMs, fix.firstRowMs),
      samePositionMs: diff(parent.correctPositionMs, fix.correctPositionMs),
    }))
    const roundMedians = rounds.map(({ round }) => {
      const values = differences.filter(pair => pair.round === round).map(pair => pair.firstMessageMs)
      return values.every(value => value !== null) ? median(values) : null
    })
    const all = roundMedians.every(value => value !== null) ? roundMedians : null
    return { id, bound, byArm, differences, roundMedians,
      medianOfRoundMedians: all ? median(all) : null,
      interval: all && mode === 'formal' ? [Math.min(...all), Math.max(...all)] : null,
      correctnessMiss: local.some(({ readings: { parent, fix } }) =>
        parent.firstRowMs === null || fix.firstRowMs === null || fix.correctPositionMs === null || fix.opening !== 'correct'),
    }
  })
  const bounded = report.filter(cell => cell.bound !== null)
  const verdict = mode === 'rehearsal' ? null :
    report.some(cell => cell.correctnessMiss) ? 'investigate-correctness' :
    bounded.some(cell => cell.interval![0] > cell.bound!) ? 'open-follow-up' :
    bounded.every(cell => cell.interval![1] <= cell.bound!) ? 'accept-and-record' : 'inconclusive'
  return { verdict, cells: report }
}

function diff(parent: number | null, fix: number | null) {
  return parent === null || fix === null ? null : fix - parent
}
