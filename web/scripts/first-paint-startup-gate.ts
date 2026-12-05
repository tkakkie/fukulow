// node web/scripts/first-paint-startup-gate.ts --reh <rehearsal-dir>
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { SCORED_NAVIGATIONS, STARTUP_FAULT_REVISION, STARTUP_WARMUPS, validStartupRuns, type StartupAttempt } from './first-paint-startup-cells.ts'
import { checkStartupF0Interleave } from './first-paint-startup-interleave.ts'
import { isF0Pair, pairedStartupCell, STARTUP_ARMS, STARTUP_BASELINE_SHA, STARTUP_COMBINED_SHA, STARTUP_REHEARSAL_LABEL,
  startupCellId, startupCellKey, startupCells } from './first-paint-startup-plan.ts'
import { checkStagedStartupReport } from './first-paint-startup-report.ts'
import type { ScheduleResult } from './first-paint-startup-schedule.ts'
import { summarizeStartupMatrix, summarizeStartupCriteria } from './first-paint-startup-summary.ts'

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

export function checkStartupRehearsal(directory: string) {
  const manifest = json(join(directory, 'matrix.json'))
  if (manifest?.mode !== '--rehearsal' || manifest.startupFaultRevision !== STARTUP_FAULT_REVISION ||
      manifest.label !== STARTUP_REHEARSAL_LABEL || !['CHECKING_REHEARSAL', 'COMPLETE'].includes(manifest.outcome) ||
      manifest.scoredRuns !== SCORED_NAVIGATIONS || manifest.warmupRuns !== STARTUP_WARMUPS ||
      !Number.isInteger(manifest.seed) || manifest.seed < 0 || manifest.seed > 0xffff_ffff) {
    throw new Error('Expected a rev 5 rehearsal matrix')
  }
  for (const arm of STARTUP_ARMS) {
    if (!/^[a-f0-9]{40}$/.test(manifest.pins?.[arm]?.sha) || !/^sha256:[a-f0-9]{64}$/.test(manifest.images?.[arm])) {
      throw new Error(`Missing rehearsal arm ${arm} provenance`)
    }
  }
  if (manifest.pins.A.sha !== STARTUP_COMBINED_SHA || manifest.pins.B.sha !== STARTUP_BASELINE_SHA ||
      [STARTUP_COMBINED_SHA, STARTUP_BASELINE_SHA].includes(manifest.pins['A′'].sha)) {
    throw new Error('Invalid rehearsal source pins')
  }
  const selected: ScheduleResult = {}
  const raw = new Map<string, StartupAttempt[]>()
  const paths = new Set(readdirSync(directory).map((name) => join(directory, name, 'results.json')).filter(existsSync))
  for (const cell of startupCells) {
    const id = startupCellId(cell)
    const path = join(directory, id, 'results.json')
    if (!paths.delete(path)) throw new Error(`Missing rehearsal cell ${id}`)
    const report = json(path)
    const failures = checkStagedStartupReport(report, cell, '--rehearsal', manifest.pins[cell.arm].sha, manifest.images[cell.arm])
    if (failures.length) throw new Error(`${id}: ${failures.join('; ')}`)
    const runs = report.rawCells[startupCellKey(cell)]
    raw.set(id, runs)
    selected[id] = { runs: validStartupRuns(runs), failures: [], reports: [relative(realpathSync(directory), realpathSync(path))] }
  }
  if (paths.size) throw new Error('Unexpected rehearsal cell reports')
  for (const cell of startupCells.filter((cell) => cell.arm === 'A′' && isF0Pair(cell))) {
    const staged = startupCellId(cell)
    const combined = startupCellId(pairedStartupCell(cell))
    const round = (id: string) => /^r([1-9]\d*)-/.exec(basename(dirname(selected[id].reports[0])))?.[1]
    const pairedRound = round(staged)
    if (!pairedRound || pairedRound !== round(combined) ||
        !checkStartupF0Interleave(raw.get(combined)!, raw.get(staged)!, Number(pairedRound) % 2 === 1 ? 'A' : 'A′')) {
      throw new Error(`${staged}: missing same-round interleaved A-F0 evidence`)
    }
  }
  const summaries = summarizeStartupMatrix(selected, true).map((cell) => ({ ...cell, reports: selected[cell.id].reports }))
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(summaries)), json(join(directory, 'summary.json')))) {
    throw new Error('Rehearsal summary disagrees with cell reports')
  }
  if (manifest.outcome === 'COMPLETE' && !isDeepStrictEqual(manifest.rehearsalChecks, summarizeStartupCriteria(summaries, true))) {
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
    console.log(`${STARTUP_REHEARSAL_LABEL}: checked ${summaries.length} cells`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
