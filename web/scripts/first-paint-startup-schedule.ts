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
const MAX_LOAD1 = 3
const LOAD_SAMPLE_MS = 15_000
const LOAD_SETTLE_TIMEOUT_MS = 600_000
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
type CellLog = { id: string; settleWaitSeconds: number; load1AtStart: number | null; inCellLoad1Max: number | null }
type RoundLog = {
  round: number; makeUp: boolean; order: string[]; hostFailures: string[]; voidCells: string[]; cells: CellLog[]
}
type LoadCheck = {
  readLoad1: () => number
  now: () => number
  sleep: (ms: number) => Promise<void>
}
export type ScheduleResult = Record<string, SelectedCell>

export async function settleStartupLoad({ readLoad1, now, sleep }: LoadCheck) {
  const startedAt = now()
  let lastLoad1: number | null = null
  while (true) {
    const waitedMs = now() - startedAt
    if (waitedMs > LOAD_SETTLE_TIMEOUT_MS) break

    const load1 = readLoad1()
    if (lastLoad1 !== null && lastLoad1 <= MAX_LOAD1 && load1 <= MAX_LOAD1) {
      return { waitedMs, load1, failures: [] }
    }
    lastLoad1 = load1
    const sleepMs = Math.min(LOAD_SAMPLE_MS, LOAD_SETTLE_TIMEOUT_MS - waitedMs)
    if (sleepMs > 0) await sleep(sleepMs)
    if (sleepMs < LOAD_SAMPLE_MS) break
  }
  return {
    waitedMs: now() - startedAt, load1: null,
    failures: [`load1 did not settle <= ${MAX_LOAD1} within ${LOAD_SETTLE_TIMEOUT_MS / 1_000} s (last ${lastLoad1 ?? 'unavailable'})`],
  }
}

export async function runStartupSchedule(options: {
  seed: number
  rounds: number
  guard: () => string[]
  settle: () => ReturnType<typeof settleStartupLoad>
  runCell: (cell: StartupCell, round: number, hostFailures: string[]) => Promise<CellRound & { inCellLoad1Max: number }>
  record: (round: RoundLog) => void
}): Promise<ScheduleResult> {
  const { rounds, guard, settle, runCell, record } = options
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

  async function runGuardedCell(cell: StartupCell, log: RoundLog, hostFailures: string[]) {
    const preFailures = guard()
    const { waitedMs, load1, failures } = preFailures.length
      ? { waitedMs: 0, load1: null, failures: preFailures }
      : await settle()
    hostFailures.push(...failures)
    if (!hostFailures.length) hostFailures.push(...guard())
    const diagnostic: CellLog = {
      id: startupCellId(cell), settleWaitSeconds: waitedMs / 1_000,
      load1AtStart: hostFailures.length ? null : load1, inCellLoad1Max: null,
    }
    log.cells.push(diagnostic)
    if (hostFailures.length) return

    const result = await runCell(cell, log.round, hostFailures)
    diagnostic.inCellLoad1Max = result.inCellLoad1Max
    hostFailures.push(...guard())
    return result
  }

  async function runRound() {
    const cells = order[next]
    const log: RoundLog = {
      round: ++next, makeUp: false, order: cells.map(startupCellId), hostFailures: [], voidCells: [], cells: [],
    }
    const provisional = new Map<string, CellRound>()
    const pendingMakeUps = new Set(makeUp)
    for (const cell of cells) {
      if (log.hostFailures.length) break
      const result = await runGuardedCell(cell, log, log.hostFailures)
      if (!result) break
      const id = startupCellId(cell)
      provisional.set(id, result)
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
    const log: RoundLog = {
      round: ++next, makeUp: true, order: cells.map(startupCellId), hostFailures: [], voidCells: [], cells: [],
    }
    for (const cell of cells) {
      const id = startupCellId(cell)
      const hostFailures: string[] = []
      const result = await runGuardedCell(cell, log, hostFailures)
      if (!result || hostFailures.length) {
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
