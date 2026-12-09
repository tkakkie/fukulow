// node web/scripts/first-paint-startup-gate.ts --reh <rehearsal-dir>
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { SCORED_NAVIGATIONS, STARTUP_FAULT_REVISION, STARTUP_WARMUPS, validStartupRuns, type StartupAttempt } from './first-paint-startup-cells.ts'
import { checkStartupInterleave } from './first-paint-startup-interleave.ts'
import { checkStartupPins, plannedStartupCells, STARTUP_ARMS, STARTUP_DIAGNOSTIC_LABEL, STARTUP_PINS, STARTUP_REHEARSAL_LABEL,
  startupCellId, startupCellKey, startupGroup, validStartupFaultModes } from './first-paint-startup-plan.ts'
import { checkStagedStartupReport } from './first-paint-startup-report.ts'
import { MAX_MAKEUP_CELLS, MAX_VOID_ROUNDS, startupMatrix, type RoundLog, type ScheduleResult } from './first-paint-startup-schedule.ts'
import { renderStartupSummary, summarizeStartupMatrix, summarizeStartupCriteria } from './first-paint-startup-summary.ts'

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

function acceptedRounds(attempts: unknown, order: string[][], groups: Map<string, string[]>) {
  if (!Array.isArray(attempts) || !attempts.length || attempts.length > order.length) throw new Error('Missing rehearsal round ledger')
  const accepted = new Map<string, number>()
  let completed = false
  let makeup = new Set<string>()
  let voidRounds = 0
  for (const [index, row] of attempts.entries()) {
    const { round, makeUp, order: scheduled, hostFailures, voidCells, cells } = row as RoundLog
    if (round !== index + 1 || typeof makeUp !== 'boolean' || !Array.isArray(hostFailures) ||
        !Array.isArray(voidCells) || !Array.isArray(cells) || makeUp !== completed) throw new Error('Invalid rehearsal round ledger')
    const expected = makeUp ? order[index].filter((id) => makeup.has(id)) : order[index]
    const started = cells.map(({ id }) => id)
    if (!isDeepStrictEqual(scheduled, expected) ||
        !isDeepStrictEqual(started, hostFailures.length ? expected.slice(0, started.length) : expected)) {
      throw new Error('Rehearsal round ledger disagrees with shuffled groups')
    }
    const voids = new Set(voidCells)
    if (voids.size !== voidCells.length || voidCells.some((id) => !started.some((lead) => groups.get(lead)?.includes(id)))) {
      throw new Error('Invalid rehearsal void cells')
    }
    if (makeUp && (!expected.length || index !== attempts.length - 1 || voids.size || hostFailures.length)) {
      throw new Error('Incomplete rehearsal make-up')
    }
    if (hostFailures.length) {
      if (++voidRounds > MAX_VOID_ROUNDS) throw new Error('Too many void rehearsal rounds')
      continue
    }
    for (const id of expected) {
      const group = groups.get(id)!
      const missing = group.filter((member) => voids.has(member))
      if (missing.length) {
        if (missing.length !== group.length) throw new Error('Partially void interleaved group')
        makeup.add(id)
      } else {
        for (const member of group) accepted.set(member, round)
      }
    }
    if (voids.size > MAX_MAKEUP_CELLS) throw new Error('Too many rehearsal make-up cells')
    if (makeUp) makeup = new Set()
    completed = true
  }
  if (!completed || makeup.size) throw new Error('Incomplete rehearsal round evidence')
  return accepted
}

export function checkStartupRehearsal(directory: string) {
  const manifest = json(join(directory, 'matrix.json'))
  if (manifest?.mode !== '--rehearsal' || manifest.startupFaultRevision !== STARTUP_FAULT_REVISION ||
      manifest.label !== STARTUP_REHEARSAL_LABEL || !['CHECKING_REHEARSAL', 'COMPLETE'].includes(manifest.outcome) ||
      manifest.scoredRuns !== SCORED_NAVIGATIONS || manifest.warmupRuns !== STARTUP_WARMUPS ||
      !Number.isInteger(manifest.seed) || manifest.seed < 0 || manifest.seed > 0xffff_ffff) {
    throw new Error(`Expected a rev ${STARTUP_FAULT_REVISION} rehearsal matrix`)
  }
  if (!validStartupFaultModes(manifest.tFaultModes) ||
      manifest.diagnostic !== (manifest.tFaultModes.includes('all-matching-T') ? STARTUP_DIAGNOSTIC_LABEL : undefined)) {
    throw new Error('Invalid rehearsal T fault modes')
  }
  if (!checkStartupPins(manifest.pins) || !isDeepStrictEqual(manifest.imageRevisions, STARTUP_PINS)) {
    throw new Error('Invalid rehearsal source pins or image revisions')
  }
  const images = STARTUP_ARMS.map((arm) => manifest.images?.[arm])
  if (images.some((image) => typeof image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image)) ||
      new Set(images).size !== STARTUP_ARMS.length || Object.keys(manifest.images).length !== STARTUP_ARMS.length) {
    throw new Error('Invalid rehearsal image IDs')
  }
  const planned = plannedStartupCells(manifest.tFaultModes)
  const schedule = startupMatrix(manifest.seed, 1 + MAX_VOID_ROUNDS + 1, planned)
  const order = schedule.map((round) => round.map(startupCellId))
  if (!isDeepStrictEqual(manifest.order, order)) throw new Error('Rehearsal order disagrees with shuffle seed and cell set')
  const groups = new Map(schedule[0].map((cell) => [startupCellId(cell), startupGroup(cell, 1).map(startupCellId)]))
  const rounds = acceptedRounds(manifest.attempts, order, groups)

  const selected: ScheduleResult = {}
  const raw = new Map<string, StartupAttempt[]>()
  const paths = new Set(readdirSync(directory).map((name) => join(directory, name, 'results.json')).filter(existsSync))
  const root = realpathSync(directory)
  for (const cell of planned) {
    const id = startupCellId(cell)
    const path = join(directory, id, 'results.json')
    if (!paths.delete(path)) throw new Error(`Missing rehearsal cell ${id}`)
    const actual = relative(root, realpathSync(path))
    const round = rounds.get(id)
    if (!round || actual !== join('attempts', `r${round}-${id}`, 'results.json')) {
      throw new Error(`${id}: missing accepted same-round rehearsal report`)
    }
    const report = json(path)
    const failures = checkStagedStartupReport(report, cell, '--rehearsal', manifest.pins[cell.arm].sha, manifest.images[cell.arm])
    if (failures.length) throw new Error(`${id}: ${failures.join('; ')}`)
    const runs = report.rawCells[startupCellKey(cell)] as StartupAttempt[]
    raw.set(id, runs)
    selected[id] = { runs: validStartupRuns(runs), failures: [], reports: [actual] }
  }
  if (paths.size) throw new Error('Unexpected rehearsal cell reports')
  for (const cell of schedule[0].filter(({ arm }) => arm !== 'B')) {
    const id = startupCellId(cell)
    const group = startupGroup(cell, rounds.get(id)!)
    if (group.some((member) => rounds.get(startupCellId(member)) !== rounds.get(id)) ||
        !checkStartupInterleave(Object.fromEntries(group.map((member) => [member.arm, raw.get(startupCellId(member))])),
          group.map(({ arm }) => arm))) throw new Error(`${id}: missing same-round interleaved group evidence`)
  }
  const summaries = summarizeStartupMatrix(selected, true, planned, manifest.requestTracing === true)
    .map((cell) => ({ ...cell, reports: selected[cell.id].reports }))
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(summaries)), json(join(directory, 'summary.json'))) ||
      renderStartupSummary(summaries, true) !== readFileSync(join(directory, 'summary.md'), 'utf8')) {
    throw new Error('Rehearsal summary disagrees with cell reports')
  }
  if (!isDeepStrictEqual(manifest.rehearsalChecks, summarizeStartupCriteria(summaries, true))) {
    throw new Error('Rehearsal criterion totals disagree with cell reports')
  }
  const unevaluated = summaries.flatMap((cell) => Object.entries(cell.rehearsalChecks ?? {}).flatMap(([id, verdict]) =>
    verdict === 'NOT EVALUATED' ? [`${cell.id} ${id}`] : []))
  if (unevaluated.length) throw new Error(`Missing rehearsal inputs for ${unevaluated.join(', ')}`)
  return summaries
}

if (import.meta.main) {
  try {
    const [flag, directory, extra] = process.argv.slice(2)
    if (flag !== '--reh' || !directory || extra) throw new Error('Expected --reh <rehearsal-dir>')
    const summaries = checkStartupRehearsal(directory)
    const diagnostic = summaries.filter(({ faultMode }) => faultMode === 'all-matching-T').length
    console.log(`${STARTUP_REHEARSAL_LABEL}: checked ${summaries.length - diagnostic} first-only cells` +
      (diagnostic ? ` and ${diagnostic} all-matching-T (DIAGNOSTIC) cells` : ''))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
