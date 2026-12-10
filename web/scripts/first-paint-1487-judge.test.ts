import { expect, it } from 'vitest'
import { judge, type Pair } from '../../load/first-paint-1487/judge.ts'
import { readSealed, requirePassingGate, verifyAnchors } from '../../load/first-paint-1487/gate.ts'
import { sha256 } from '../../load/first-paint-1487/pins.ts'
import { cells, samples, schedule, warmups } from '../../load/first-paint-1487/plan.ts'

function formal(delta: (cell: typeof cells[number], round: number, pair: number) => number = cell => cell.bound ?? 0): Pair[] {
  return schedule('formal').flatMap(({ round, cells }) => cells.flatMap(cell =>
    Array.from({ length: samples }, (_, pair) => {
      const firstRowMs = 100 + delta(cell, round, pair)
      return { round, cell: cell.id, pair, readings: {
        parent: { firstRowMs: 100, correctPositionMs: 100, opening: 'correct', order: 'list-first' },
        fix: { firstRowMs, correctPositionMs: firstRowMs, opening: 'correct', order: 'list-first' },
      } }
    })))
}

it('uses six medians of five differences and accepts upper endpoints exactly at their bounds', () => {
  const pairs = formal((cell, round, pair) => (cell.bound ?? 0) - 5 + round + (pair - 2) * 5)
  const result = judge('formal', pairs)
  expect(result.verdict).toBe('accept-and-record')
  const natural = result.cells.find(cell => cell.id === 'channel-2/natural')
  expect(natural).toMatchObject({ roundMedians: [95, 96, 97, 98, 99, 100], interval: [95, 100], medianOfRoundMedians: 97.5 })
})

it('uses a strict lower bound for follow-up, before any inconclusive cell', () => {
  const cross = formal((cell, round) => (cell.bound ?? 0) + round)
  expect(judge('formal', cross).verdict).toBe('inconclusive')
  const over = formal((cell, round) => (cell.bound ?? 0) + round + (cell.id === 'channel-2/list-delayed' ? 1 : 0))
  expect(judge('formal', over).verdict).toBe('open-follow-up')
})

it.each(['parent', 'fix'] as const)('investigates a %s first-Message miss before timing', arm => {
  const pairs = formal(cell => (cell.bound ?? 0) + 1)
  pairs.find(pair => pair.cell === 'channel-2/natural')!.readings[arm] =
    { firstRowMs: null, correctPositionMs: null, opening: null, order: 'unobserved' }
  expect(judge('formal', pairs).verdict).toBe('investigate-correctness')
})

it('keeps wrong parent openings as data but investigates a missing fix marker', () => {
  const pairs = formal()
  const target = pairs.find(pair => pair.cell === 'channel-2/list-delayed')!
  target.readings.parent = { firstRowMs: 100, correctPositionMs: null, opening: 'bottom', order: 'timeline-first' }
  expect(judge('formal', pairs).verdict).toBe('accept-and-record')
  expect(judge('formal', pairs).cells.find(cell => cell.id === target.cell)?.differences)
    .toContainEqual(expect.objectContaining({ samePositionMs: null }))
  target.readings.fix = { firstRowMs: 400, correctPositionMs: null, opening: 'other', order: 'timeline-first' }
  expect(judge('formal', pairs).verdict).toBe('investigate-correctness')
})

it.each(['bottom', 'other'] as const)('investigates a fix opening at %s even if it later reaches the correct position', opening => {
  const pairs = formal()
  pairs.find(pair => pair.cell === 'channel-2/natural')!.readings.fix =
    { firstRowMs: 100, correctPositionMs: 120, opening, order: 'list-first' }
  expect(judge('formal', pairs).verdict).toBe('investigate-correctness')
})

it('reports superseded latency without using it in the verdict', () => {
  const result = judge('formal', formal(cell => cell.bound === null ? 19_000 : cell.bound))
  expect(result.verdict).toBe('accept-and-record')
  for (const id of ['channel-2/superseded', 'channel-3/superseded']) {
    expect(result.cells.find(cell => cell.id === id)).toMatchObject({ bound: null, correctnessMiss: false, medianOfRoundMedians: 19_000 })
  }
})

const missed = { firstRowMs: null, correctPositionMs: null, opening: null, order: 'unobserved' } as const
it.each(['channel-2/superseded', 'channel-3/superseded'].flatMap(id => [
  { id, arm: 'parent' as const, miss: 'first Message', reading: missed },
  { id, arm: 'fix' as const, miss: 'first Message', reading: missed },
  { id, arm: 'fix' as const, miss: 'correct position', reading: { firstRowMs: 400, correctPositionMs: null, opening: 'other', order: 'timeline-first' } as const },
]))('investigates a $arm $miss miss in report-only $id before timing', ({ id, arm, reading }) => {
  const pairs = formal(cell => (cell.bound ?? 0) + 1)
  expect(judge('formal', pairs).verdict).toBe('open-follow-up')
  pairs.find(pair => pair.cell === id)!.readings[arm] = { ...reading }
  const result = judge('formal', pairs)
  expect(result.verdict).toBe('investigate-correctness')
  expect(result.cells.find(cell => cell.id === id)).toMatchObject({ bound: null, correctnessMiss: true })
})

it('rejects incomplete, duplicate and tampered inputs', () => {
  const pairs = formal()
  expect(() => judge('formal', pairs.slice(1))).toThrow('Incomplete')
  expect(() => judge('formal', [...pairs, pairs[0]])).toThrow('duplicate')
  pairs[0].readings.fix.correctPositionMs = -1
  expect(() => judge('formal', pairs)).toThrow('Invalid')
  const original = '{"round":0}\n'
  expect(readSealed(original, sha256(original))).toEqual([{ round: 0 }])
  expect(() => readSealed('{"round":1}\n', sha256(original))).toThrow('tampered')
})

it('refuses formal startup when the rehearsal gate is missing', () => {
  expect(() => requirePassingGate('/dev/null/never-a-gate.json', { harness: 'unused', images: {} as never })).toThrow()
})

it('uses explicit rehearsal shape and requires anchor discrimination for its gate', () => {
  const pairs = formal().filter(({ round }) => round === 0)
  expect(judge('rehearsal', pairs).verdict).toBeNull()
  expect(() => verifyAnchors(pairs)).toThrow('anchor discrimination')
  for (const pair of pairs.filter(({ cell }) => ['channel-2/list-delayed', 'channel-2/superseded'].includes(cell))) {
    pair.readings.parent = { firstRowMs: 10, correctPositionMs: null, opening: 'bottom', order: 'timeline-first' }
  }
  expect(() => verifyAnchors(pairs)).not.toThrow()
  expect(() => judge('rehearsal', formal())).toThrow('Invalid')
})

it('shuffles all eight cells and reverses the starting arm while alternating across cell boundaries', () => {
  const rounds = schedule('formal')
  expect(rounds).toHaveLength(6)
  for (const round of rounds) {
    expect(new Set(round.cells.map(({ id }) => id)).size).toBe(8)
    expect(round.order(samples)[0]).not.toBe(round.order(samples - 1)[0])
    expect(round.order(warmups)[0]).toBe(round.order(0)[0])
  }
  expect(rounds[0].order(0)[0]).not.toBe(rounds[1].order(0)[0])
  expect(rounds[0].cells.map(({ id }) => id)).not.toEqual(rounds[1].cells.map(({ id }) => id))
})
