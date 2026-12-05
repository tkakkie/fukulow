import { expect, it } from 'vitest'
import { runStartupSchedule, settleStartupLoad, startupCellId, startupCells, startupMatrix } from './first-paint-startup-schedule.ts'
import { faultTarget, pairedStartupCell } from './first-paint-startup-plan.ts'
import { replaceStartupNavigations, type StartupAttempt } from './first-paint-startup-cells.ts'

const valid = (run: number): StartupAttempt => ({ run, timelineVisibleMs: 100, validityFailures: [] }) as unknown as StartupAttempt
const invalid = (run: number): StartupAttempt => ({ run, captureError: 'fixture', validityFailures: ['capture_failed'] })
const goodRound = () => Array.from({ length: 5 }, (_, index) => valid(index + 1))
type RoundLog = Parameters<Parameters<typeof runStartupSchedule>[0]['record']>[0]

function fakeHost(readLoad1 = () => 2) {
  let elapsed = 0
  const now = () => elapsed
  const sleep = async (ms: number) => { elapsed += ms }
  return { guard: () => [], now, runPair: async () => ({ runs: goodRound(), report: '1',
    paired: { runs: goodRound(), report: '1' }, inCellLoad1Max: 8 }), settle: () => settleStartupLoad({ readLoad1, now, sleep }) }
}

it('replays the same shuffle and schedules the complete cell matrix in every round', () => {
  const order = startupMatrix(1173, 3)
  expect(order).toEqual(startupMatrix(1173, 3))
  expect(order).not.toEqual(startupMatrix(1174, 3))
  expect(order[0]).not.toEqual(order[1])
  expect(order).toHaveLength(3)
  const keys = (round: typeof order[number]) =>
    round.map(({ arm, condition, path, profile }) => [arm, condition, path, profile].join('|')).sort()
  for (const round of order) {
    expect(round).toHaveLength(52)
    expect(new Set(keys(round)).size).toBe(52)
    expect(keys(round)).toEqual(keys(order[0]))
    expect(round.filter((cell) => cell.arm === 'B')).toHaveLength(4)
    expect(round.filter((cell) => cell.arm === 'B').every((cell) => cell.fault === 'none')).toBe(true)
    expect(new Set(round.filter((cell) => cell.arm === 'A′').map((cell) => cell.fault))).toEqual(new Set([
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

it('waits for consecutive low readings before the first cell and settles again before later cells', async () => {
  const readings = [4, 3, 4, 3, 2]
  const host = fakeHost(() => readings.shift() ?? 2)
  const log: RoundLog[] = []
  const starts: number[] = []
  await runStartupSchedule({
    ...host, seed: 1173, rounds: 1, record: (round) => log.push(round),
    async runCell() {
      starts.push(host.now())
      return { runs: goodRound(), inCellLoad1Max: 2.5 }
    },
  })
  expect(starts.slice(0, 2)).toEqual([60_000, 75_000])
  expect(log[0].cells).toHaveLength(52)
  expect(log[0].cells[0]).toEqual({
    id: log[0].order[0], settleWaitSeconds: 60, load1AtStart: 2, inCellLoad1Max: 2.5,
  })
  expect(log[0].cells.slice(1).every((cell) => cell.settleWaitSeconds === 15)).toBe(true)
})

it('voids the round when load1 times out and discards any cells that already ran', async () => {
  let busyUntil = 0
  const host = fakeHost((): number => host.now() < busyUntil ? 4.5 : 3)
  const log: RoundLog[] = []
  const result = await runStartupSchedule({
    ...host, seed: 1173, rounds: 1, record: (round) => log.push(round),
    async runCell(_cell, round) {
      if (round === 1) busyUntil = host.now() + 600_001
      return { runs: goodRound(), report: String(round), inCellLoad1Max: 3 }
    },
  })
  expect(log.map(({ round }) => round)).toEqual([1, 2])
  expect(log[0].hostFailures).toEqual(['load1 did not settle <= 3 within 600 s (last 4.5)'])
  expect(log[0].cells).toEqual([
    { id: log[0].order[0], settleWaitSeconds: 15, load1AtStart: 3, inCellLoad1Max: 3 },
    { id: log[0].order[1], settleWaitSeconds: 600, load1AtStart: null, inCellLoad1Max: null },
  ])
  expect(result[log[0].order[0]].reports).toEqual(['2'])
})

it('records high in-cell load without voiding the round', async () => {
  const log: RoundLog[] = []
  const result = await runStartupSchedule({
    ...fakeHost(), seed: 1173, rounds: 1, record: (round) => log.push(round),
    async runCell() { return { runs: goodRound(), inCellLoad1Max: 8 } },
  })
  expect(log).toHaveLength(1)
  expect(log[0].hostFailures).toEqual([])
  expect(log[0].cells.every(({ inCellLoad1Max }) => inCellLoad1Max === 8)).toBe(true)
  expect(Object.values(result).every(({ runs }) => runs.length === 5)).toBe(true)
})

it('settles before the first cell of a reshuffled replacement round and discards the host-void round', async () => {
  const readings: number[] = []
  const host = fakeHost(() => readings.shift() ?? 2)
  const log: RoundLog[] = []
  const starts: { round: number; at: number }[] = []
  let voidedAt = 0
  const result = await runStartupSchedule({
    ...host, seed: 1173, rounds: 3,
    record(round) {
      log.push(round)
      if (round.round === 2) {
        voidedAt = host.now()
        readings.push(5, 3, 2)
      }
    },
    async runPair(_cell, round, failures) {
      starts.push({ round, at: host.now() })
      if (round === 2) failures.push('AC power missing')
      const result = { runs: goodRound(), report: String(round) }
      return { ...result, paired: result, inCellLoad1Max: 2 }
    },
    async runCell(_cell, round, failures) {
      starts.push({ round, at: host.now() })
      if (round === 2) failures.push('AC power missing')
      return { runs: goodRound(), report: String(round), inCellLoad1Max: 2 }
    },
  })
  expect(starts.filter(({ round }) => round === 2)).toHaveLength(1)
  expect(log.map(({ round }) => round)).toEqual([1, 2, 3, 4])
  expect(log[1].hostFailures).toEqual(['AC power missing'])
  expect(starts.find(({ round }) => round === 3)?.at).toBe(voidedAt + 30_000)
  expect(log[2].cells[0]).toMatchObject({ settleWaitSeconds: 30, load1AtStart: 2 })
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
    ...fakeHost(), seed: 3, rounds: 3, record: () => {},
    async runCell(cell, round) {
      const voidCell = (cell === a && round <= 2) || (cell === b && round === 1)
      return { runs: voidCell ? [...goodRound().slice(0, 4), ...Array.from({ length: 6 }, (_, i) => invalid(i + 5))] : goodRound(),
        report: String(round), inCellLoad1Max: 2 }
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
    ...fakeHost(), seed: 3, rounds: 3, guard: () => ['AC power missing'], record: () => {},
    async settle() { throw new Error('host guard must fail before any wait') },
    async runCell() { throw new Error('should not run cells') },
  })).rejects.toThrow('more than two rounds')
  await expect(runStartupSchedule({
    ...fakeHost(), seed: 3, rounds: 3, record: () => {},
    async runCell(cell) { return { runs: startupCells.indexOf(cell) < 4 || cell.condition === 'D1' ? [] : goodRound(), inCellLoad1Max: 2 } },
  })).rejects.toThrow('More than four cells')
})

it('voids one guarded make-up without a retry and keeps a clean make-up with the same replacement limit', async () => {
  const [a, b] = startupCells
  const log: RoundLog[] = []
  const result = await runStartupSchedule({
    ...fakeHost(), seed: 3, rounds: 3, record: (round) => log.push(round),
    async runCell(cell, round, failures) {
      if (round === 1 && (cell === a || cell === b)) {
        return { runs: await replaceStartupNavigations(5, async (run) => invalid(run)), inCellLoad1Max: 2 }
      }
      if (round === 4) {
        if (cell === a) failures.push('AC power missing')
        return { runs: await replaceStartupNavigations(5, async (run) => run % 2 ? invalid(run) : valid(run)),
          report: 'make-up', inCellLoad1Max: 2 }
      }
      return { runs: goodRound(), inCellLoad1Max: 2 }
    },
  })
  expect(log.map(({ round }) => round)).toEqual([1, 2, 3, 4])
  expect(log[3].hostFailures).toEqual([`${startupCellId(a)}: AC power missing`])
  expect(log[3].cells.map(({ settleWaitSeconds }) => settleWaitSeconds)).toEqual([15, 15])
  expect(result[startupCellId(a)].runs).toHaveLength(10)
  expect(result[startupCellId(a)].failures).toContain('Make-up host guard: AC power missing')
  expect(result[startupCellId(b)].runs).toHaveLength(15)
})

it('voids a make-up cell that cannot settle and still settles before the next make-up cell', async () => {
  const affected = startupCells.slice(0, 2)
  const log: RoundLog[] = []
  let busyUntil = 0
  const host = fakeHost((): number => host.now() < busyUntil ? 5 : 2)
  const result = await runStartupSchedule({
    ...host, seed: 3, rounds: 1,
    record(round) {
      log.push(round)
      if (round.round === 1) busyUntil = host.now() + 600_001
    },
    async runCell(cell, round) {
      return { runs: round === 1 && affected.includes(cell) ? [] : goodRound(), inCellLoad1Max: 2 }
    },
  })
  expect(log).toHaveLength(2)
  const makeUp = log[1]
  const [voided, accepted] = makeUp.order
  expect(makeUp.hostFailures).toEqual([`${voided}: load1 did not settle <= 3 within 600 s (last 5)`])
  expect(makeUp.voidCells).toEqual([voided])
  expect(makeUp.cells.map(({ settleWaitSeconds }) => settleWaitSeconds)).toEqual([600, 30])
  expect(result[voided].runs).toHaveLength(0)
  expect(result[accepted].runs).toHaveLength(5)
})

it('constructs exactly eight diagnostic T-fault cells and runs each A control with its A′ F0 cell', () => {
  const diagnostics = startupCells.filter((cell) => cell.condition.endsWith('-T'))
  expect(diagnostics).toHaveLength(8)
  expect(new Set(diagnostics.map(({ path, profile }) => `${path}|${profile}`)).size).toBe(4)
  for (const cell of diagnostics) {
    expect(cell.arm).toBe('A′')
    expect(cell.fault).toBe(cell.condition === 'D2-T' ? 'delay:1000' : 'hang')
    expect(faultTarget(cell)).toBe('timeline')
  }
  expect(startupCells.filter((cell) => cell.arm === 'A')).toHaveLength(4)
  expect(startupCells.filter((cell) => cell.arm === 'A' || cell.arm === 'B').every((cell) => cell.condition === 'F0')).toBe(true)
  expect(startupCells.some((cell) => cell.arm === 'A′' && cell.condition === 'D2' && faultTarget(cell) === 'list')).toBe(true)
})

it('makes up both F0 arms together if only one arm falls short', async () => {
  const log: RoundLog[] = []
  const paired = startupCells.find((cell) => cell.arm === 'A′' && cell.condition === 'F0')!
  const id = startupCellId(paired)
  const a = startupCellId(pairedStartupCell(paired))
  const result = await runStartupSchedule({
    ...fakeHost(), seed: 3, rounds: 1, record: (round) => log.push(round),
    async runCell() { return { runs: goodRound(), inCellLoad1Max: 2 } },
    async runPair(cell, round) {
      return { runs: goodRound(), report: `staged-${round}`, inCellLoad1Max: 2,
        paired: { runs: round === 1 && startupCellId(cell) === id ? [] : goodRound(), report: `combined-${round}` } }
    },
  })
  expect(log[0].voidCells).toEqual([id, a])
  expect(log[1].order).toEqual([id])
  expect(result[id].reports).toEqual(['staged-2'])
  expect(result[a].reports).toEqual(['combined-2'])
})
