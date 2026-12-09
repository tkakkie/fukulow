import type { StartupAttempt } from './first-paint-startup-cells.ts'
import { SCORED_NAVIGATIONS, validStartupRuns } from './first-paint-startup-cells.ts'
import { startupGroup, startupCellId, startupCells, type StartupCell } from './first-paint-startup-plan.ts'
export { startupCellId, startupCellKey, startupCells, STARTUP_BASELINE_SHA } from './first-paint-startup-plan.ts'

export const FORMAL_ROUNDS = 3
export const MAX_VOID_ROUNDS = 2
export const MAX_MAKEUP_CELLS = 4
const MAX_LOAD1 = 3
const LOAD_SAMPLE_MS = 15_000
const LOAD_SETTLE_TIMEOUT_MS = 600_000

export function startupMatrix(seed: number, rounds: number, planned = startupCells) {
  let state = seed
  return Array.from({ length: rounds }, () => {
    const order = planned.filter(({ arm }) => arm === 'B' || arm === 'A′')
    for (let i = order.length - 1; i > 0; i--) {
      state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0
      const j = Math.floor(state / 2 ** 32 * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    return order
  })
}

export type CellRound = { runs: StartupAttempt[]; report?: string; failure?: string }
type SelectedCell = { runs: ReturnType<typeof validStartupRuns>; reports: string[]; failures: string[] }
type CellLog = { id: string; settleWaitSeconds: number; load1AtStart: number | null; inCellLoad1Max: number | null }
export type RoundLog = {
  round: number; makeUp: boolean; order: string[]; hostFailures: string[]; voidCells: string[]; cells: CellLog[]
}
type LoadCheck = {
  readLoad1: () => number
  now: () => number
  sleep: (ms: number) => Promise<void>
}
type CellExecution = CellRound & { inCellLoad1Max: number }
type GroupExecution = { members: Record<string, CellRound>; inCellLoad1Max: number }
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
  runCell: (cell: StartupCell, round: number, hostFailures: string[]) => Promise<CellExecution>
  runGroup: (cells: StartupCell[], round: number, hostFailures: string[]) => Promise<GroupExecution>
  planned?: StartupCell[]
  record: (round: RoundLog) => void
}): Promise<ScheduleResult> {
  const { rounds, guard, settle, runCell, runGroup, record, planned = startupCells } = options
  const order = startupMatrix(options.seed, rounds + MAX_VOID_ROUNDS + 1, planned)
  const accepted: ScheduleResult = Object.fromEntries(planned.map((cell) =>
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

    const group = startupGroup(cell, log.round)
    if (group.length === 1) {
      const result = await runCell(cell, log.round, hostFailures)
      diagnostic.inCellLoad1Max = result.inCellLoad1Max
      hostFailures.push(...guard())
      return [[diagnostic.id, result] as const]
    }
    const result = await runGroup(group, log.round, hostFailures)
    diagnostic.inCellLoad1Max = result.inCellLoad1Max
    hostFailures.push(...guard())
    const ids = group.map(startupCellId)
    const complete = ids.every((id) => validStartupRuns(result.members[id]?.runs ?? []).length === SCORED_NAVIGATIONS)
    const failure = ids.map((id) => result.members[id]?.failure).find(Boolean) ?? 'Interleaved group navigation shortfall'
    return ids.map((id) => [id, complete ? result.members[id] : { runs: [], failure }] as const)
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
      for (const [id, cellResult] of result) {
        provisional.set(id, cellResult)
        if (validStartupRuns(cellResult.runs).length !== SCORED_NAVIGATIONS) {
          log.voidCells.push(id)
          pendingMakeUps.add(id)
        }
      }
      if (!log.hostFailures.length && pendingMakeUps.size > MAX_MAKEUP_CELLS) {
        record(log)
        throw new Error('More than four cells need a make-up round')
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
      const hostFailures: string[] = []
      const result = await runGuardedCell(cell, log, hostFailures)
      if (!result || hostFailures.length) {
        for (const member of startupGroup(cell, log.round)) {
          const id = startupCellId(member)
          log.hostFailures.push(...hostFailures.map((failure) => `${id}: ${failure}`))
          log.voidCells.push(id)
          accept(id, { runs: [], failure: `Make-up host guard: ${hostFailures.join('; ')}` }, log.round)
        }
      } else {
        for (const [id, cellResult] of result) {
          if (validStartupRuns(cellResult.runs).length !== SCORED_NAVIGATIONS) log.voidCells.push(id)
          accept(id, cellResult, log.round)
        }
      }
    }
    record(log)
  }
  return accepted
}
