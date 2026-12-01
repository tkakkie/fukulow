import type { StartupAttempt } from './first-paint-startup-cells.ts'
import { SCORED_NAVIGATIONS, validStartupRuns } from './first-paint-startup-cells.ts'
import { STARTUP_PATHS, STARTUP_PROFILES } from './first-paint-startup-treatment.ts'

const conditions = {
  F0: 'none', D1: 'delay:250', D2: 'delay:1000', D3: 'delay:3000', D4: 'delay:9000',
  E1: 'status:500', E2: 'status:503', E3: 'reset', E4: 'invalid', T1: 'hang',
} as const
export const STARTUP_BASELINE_SHA = '6b425ae9821a1baa3745f5c42e1faa3520d5fd1a'
export const FORMAL_ROUNDS = 3
export const MAX_VOID_ROUNDS = 2
export const MAX_MAKEUP_CELLS = 4
export const startupCells = (['B', 'A'] as const).flatMap((arm) =>
  (Object.keys(conditions) as Array<keyof typeof conditions>).filter((condition) => arm === 'A' || condition === 'F0')
    .flatMap((condition) => STARTUP_PATHS.flatMap((path) =>
      STARTUP_PROFILES.map((profile) => ({ arm, condition, fault: conditions[condition], path, profile })),
    )),
)
export type StartupCell = typeof startupCells[number]
export const startupCellId = ({ arm, condition, path, profile }: StartupCell) =>
  `${arm}-${condition}-${path === '/' ? 'root' : 'channel'}-${profile}`
export const startupCellKey = ({ path, profile }: StartupCell) => `${path}|${profile}|warm`

export function startupMatrix(seed: number, rounds: number) {
  let state = seed
  return Array.from({ length: rounds }, () => {
    const order = [...startupCells]
    for (let i = order.length - 1; i > 0; i--) {
      state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0
      const j = Math.floor(state / 2 ** 32 * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    return order
  })
}

type CellRound = { runs: StartupAttempt[]; report?: string; failure?: string }
type SelectedCell = { runs: ReturnType<typeof validStartupRuns>; reports: string[]; failures: string[] }
type RoundLog = { round: number; makeUp: boolean; order: string[]; hostFailures: string[]; voidCells: string[] }
export type ScheduleResult = Record<string, SelectedCell>

export async function runStartupSchedule(options: {
  seed: number
  rounds: number
  guard: () => string[]
  runCell: (cell: StartupCell, round: number, hostFailures: string[]) => Promise<CellRound>
  record: (round: RoundLog) => void
}): Promise<ScheduleResult> {
  const { rounds, guard, runCell, record } = options
  const order = startupMatrix(options.seed, rounds + MAX_VOID_ROUNDS + 1)
  const accepted: ScheduleResult = Object.fromEntries(startupCells.map((cell) =>
    [startupCellId(cell), { runs: [], reports: [], failures: [] }]))
  const makeUp = new Set<string>()
  let next = 0
  let voidRounds = 0

  function accept(id: string, result: CellRound, round: number) {
    const valid = validStartupRuns(result.runs)
    const destination = accepted[id]
    if (valid.length !== SCORED_NAVIGATIONS) {
      destination.failures.push(result.failure ??
        `Round ${round}: ${valid.length}/${SCORED_NAVIGATIONS} valid (${[...new Set(result.runs.flatMap((run) => run.validityFailures))].join(', ')})`)
    } else {
      destination.runs.push(...valid)
      if (result.report) destination.reports.push(result.report)
    }
  }

  async function runRound() {
    const cells = order[next]
    const log = { round: ++next, makeUp: false, order: cells.map(startupCellId), hostFailures: guard(), voidCells: [] as string[] }
    const provisional = new Map<string, CellRound>()
    const pendingMakeUps = new Set(makeUp)
    for (const cell of cells) {
      if (log.hostFailures.length) break
      const id = startupCellId(cell)
      const result = await runCell(cell, log.round, log.hostFailures)
      provisional.set(id, result)
      log.hostFailures.push(...guard())
      if (validStartupRuns(result.runs).length !== SCORED_NAVIGATIONS) {
        log.voidCells.push(id)
        pendingMakeUps.add(id)
        if (!log.hostFailures.length && pendingMakeUps.size > MAX_MAKEUP_CELLS) {
          record(log)
          throw new Error('More than four cells need a make-up round')
        }
      }
    }
    if (log.hostFailures.length) {
      record(log)
      if (++voidRounds > MAX_VOID_ROUNDS) throw new Error('Host guard voided more than two rounds')
      return false
    }
    for (const id of pendingMakeUps) makeUp.add(id)
    for (const [id, result] of provisional) accept(id, result, log.round)
    record(log)
    return true
  }

  let complete = 0
  while (complete < rounds) {
    if (await runRound()) complete++
  }
  if (makeUp.size) {
    const cells = order[next].filter((cell) => makeUp.has(startupCellId(cell)))
    const log: RoundLog = { round: ++next, makeUp: true, order: cells.map(startupCellId), hostFailures: [], voidCells: [] }
    for (const cell of cells) {
      const id = startupCellId(cell)
      const hostFailures = guard()
      const result = hostFailures.length ? { runs: [] } : await runCell(cell, log.round, hostFailures)
      hostFailures.push(...guard())
      if (hostFailures.length) {
        log.hostFailures.push(...hostFailures.map((failure) => `${id}: ${failure}`))
        log.voidCells.push(id)
        accept(id, { runs: [], failure: `Make-up host guard: ${hostFailures.join('; ')}` }, log.round)
      } else {
        if (validStartupRuns(result.runs).length !== SCORED_NAVIGATIONS) log.voidCells.push(id)
        accept(id, result, log.round)
      }
    }
    record(log)
  }
  return accepted
}
