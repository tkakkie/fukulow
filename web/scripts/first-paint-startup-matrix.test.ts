import { expect, it } from 'vitest'
import { startupMatrix } from './first-paint-startup-matrix.ts'

it('replays the same shuffle and schedules the complete cell matrix in every round', () => {
  const order = startupMatrix(1173, 3)
  expect(order).toEqual(startupMatrix(1173, 3))
  expect(order).not.toEqual(startupMatrix(1174, 3))
  expect(order[0]).not.toEqual(order[1])
  expect(order).toHaveLength(3)
  const keys = (round: typeof order[number]) =>
    round.map(({ arm, condition, path, profile }) => [arm, condition, path, profile].join('|')).sort()
  for (const round of order) {
    expect(round).toHaveLength(44)
    expect(new Set(keys(round)).size).toBe(44)
    expect(keys(round)).toEqual(keys(order[0]))
    expect(round.filter((cell) => cell.arm === 'B')).toHaveLength(4)
    expect(round.filter((cell) => cell.arm === 'B').every((cell) => cell.fault === 'none')).toBe(true)
    expect(new Set(round.filter((cell) => cell.arm === 'A').map((cell) => cell.fault))).toEqual(new Set([
      'none', 'delay:250', 'delay:1000', 'delay:3000', 'delay:9000', 'status:500', 'status:503', 'abort', 'invalid', 'hang',
    ]))
  }
})
