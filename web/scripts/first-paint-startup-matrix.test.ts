import { expect, it } from 'vitest'
import { runStartupSchedule, startupCellId, startupCells, startupMatrix } from './first-paint-startup-schedule.ts'
import { replaceStartupNavigations, type StartupAttempt } from './first-paint-startup-cells.ts'

const valid = (run: number): StartupAttempt => ({ run, timelineVisibleMs: 100, validityFailures: [] }) as unknown as StartupAttempt
const invalid = (run: number): StartupAttempt => ({ run, captureError: 'fixture', validityFailures: ['capture_failed'] })
const goodRound = () => Array.from({ length: 5 }, (_, index) => valid(index + 1))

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
      'none', 'delay:250', 'delay:1000', 'delay:3000', 'delay:9000', 'status:500', 'status:503', 'reset', 'invalid', 'hang',
    ]))
  }
})

it('replaces a void navigation immediately and stops after five replacements', async () => {
  const attempts = await replaceStartupNavigations(5, async (run) => run % 2 === 1 ? invalid(run) : valid(run))
  expect(attempts.map(({ run }) => run)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(attempts.filter(({ validityFailures }) => !validityFailures.length)).toHaveLength(5)
  const exhausted = await replaceStartupNavigations(5, async (run) => invalid(run))
  expect(exhausted).toHaveLength(6)
})

it('appends a reshuffled replacement round and discards provisional navigations from a host-void round', async () => {
  const log: Array<{ round: number; order: string[]; hostFailures: string[] }> = []
  const chosen: number[] = []
  const result = await runStartupSchedule({
    seed: 1173, rounds: 3, guard: () => [], record: (round) => log.push(round),
    async runCell(_cell, round, failures) {
      chosen.push(round)
      if (round === 2) failures.push('AC power missing')
      return { runs: goodRound(), report: String(round) }
    },
  })
  expect(chosen.filter((round) => round === 2)).toHaveLength(1)
  expect(log.map(({ round }) => round)).toEqual([1, 2, 3, 4])
  expect(log[1].hostFailures).toEqual(['AC power missing'])
  expect(log[3].order).not.toEqual(log[1].order)
  for (const selected of Object.values(result)) {
    expect(selected.runs).toHaveLength(15)
    expect(selected.reports).toEqual(['1', '3', '4'])
  }
})

it('adds one make-up per affected cell, discards partial cell rounds and reports remaining shortfalls', async () => {
  const a = startupCells[0]
  const b = startupCells[1]
  const result = await runStartupSchedule({
    seed: 3, rounds: 3, guard: () => [], record: () => {},
    async runCell(cell, round) {
      const voidCell = (cell === a && round <= 2) || (cell === b && round === 1)
      return { runs: voidCell ? [...goodRound().slice(0, 4), ...Array.from({ length: 6 }, (_, i) => invalid(i + 5))] : goodRound(),
        report: String(round) }
    },
  })
  expect(result[startupCellId(a)].reports).toEqual(['3', '4'])
  expect(result[startupCellId(a)].runs).toHaveLength(10)
  expect(result[startupCellId(a)].failures).toHaveLength(2)
  expect(result[startupCellId(b)].runs).toHaveLength(15)
  expect(result[startupCellId(b)].reports).toEqual(['2', '3', '4'])
})

it('stops on the third void round or the fifth cell requiring a make-up', async () => {
  await expect(runStartupSchedule({
    seed: 3, rounds: 3, guard: () => ['load1'], record: () => {},
    async runCell() { throw new Error('should not run cells') },
  })).rejects.toThrow('more than two rounds')
  await expect(runStartupSchedule({
    seed: 3, rounds: 3, guard: () => [], record: () => {},
    async runCell(cell) { return { runs: startupCells.indexOf(cell) < 5 ? [] : goodRound() } },
  })).rejects.toThrow('More than four cells')
})

it('voids one guarded make-up without a retry and keeps a clean make-up with the same replacement limit', async () => {
  const [a, b] = startupCells
  const log: Array<{ round: number; makeUp: boolean; hostFailures: string[] }> = []
  const result = await runStartupSchedule({
    seed: 3, rounds: 3, guard: () => [], record: (round) => log.push(round),
    async runCell(cell, round, failures) {
      if (round === 1 && (cell === a || cell === b)) return { runs: await replaceStartupNavigations(5, async (run) => invalid(run)) }
      if (round === 4) {
        if (cell === a) failures.push('AC power missing')
        return { runs: await replaceStartupNavigations(5, async (run) => run % 2 ? invalid(run) : valid(run)), report: 'make-up' }
      }
      return { runs: goodRound() }
    },
  })
  expect(log.map(({ round }) => round)).toEqual([1, 2, 3, 4])
  expect(log[3].hostFailures).toEqual([`${startupCellId(a)}: AC power missing`])
  expect(result[startupCellId(a)].runs).toHaveLength(10)
  expect(result[startupCellId(a)].failures).toContain('Make-up host guard: AC power missing')
  expect(result[startupCellId(b)].runs).toHaveLength(15)
})
