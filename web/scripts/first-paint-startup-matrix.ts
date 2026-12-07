// Run under the Mac launcher after the applicable go.
// node web/scripts/first-paint-startup-matrix.ts config.json --rehearsal
// node web/scripts/first-paint-startup-matrix.ts config.json --formal <rehearsal-dir>
// node web/scripts/first-paint-startup-matrix.ts config.json --check
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseHostBusy } from '../../load/launcher/host-busy.ts'
import { SCORED_NAVIGATIONS, STARTUP_FAULT_REVISION, STARTUP_WARMUPS } from './first-paint-startup-cells.ts'
import { FORMAL_ROUNDS, MAX_VOID_ROUNDS, runStartupSchedule, settleStartupLoad, startupMatrix } from './first-paint-startup-schedule.ts'
import { checkStartupPins, plannedStartupCells, STARTUP_ARMS, STARTUP_DIAGNOSTIC_LABEL, STARTUP_PROJECTS,
  STARTUP_REHEARSAL_LABEL, STARTUP_SERVICES, STARTUP_WORKLOAD_LABEL, startupCellId, validStartupFaultModes,
  type StartupArm } from './first-paint-startup-plan.ts'
import { startupCellRunner, type StartupImage } from './first-paint-startup-run-cell.ts'
import { renderStartupSummary, summarizeStartupMatrix, summarizeStartupCriteria } from './first-paint-startup-summary.ts'
import type { StartupFaultMode } from './first-paint-startup-fault.ts'

type Config = {
  out: string
  seed: number
  hostGuard: string
  images: Record<StartupArm, StartupImage>
  tFaultModes: StartupFaultMode[]
}

export function startupMatrixConfig(raw: string): Config {
  const config: Config = JSON.parse(raw)
  if (!config || !Number.isInteger(config.seed) || config.seed < 0 || config.seed > 0xffff_ffff) {
    throw new Error('Expected a uint32 shuffle seed')
  }
  if (!checkStartupPins(config.images)) throw new Error('Unexpected source pins')
  if (!validStartupFaultModes(config.tFaultModes)) throw new Error('Invalid tFaultModes')
  if (typeof config.out !== 'string' || !config.out.trim() || typeof config.hostGuard !== 'string' || !config.hostGuard.trim()) {
    throw new Error('Expected output directory and host guard')
  }
  return config
}

function printPlan(config: Config) {
  const planned = plannedStartupCells(config.tFaultModes)
  console.log(`Selected ${planned.length} cells (${config.tFaultModes.join(', ')}); launcher workloadLabel ${STARTUP_WORKLOAD_LABEL}`)
  console.log('first-only: 104 cells, 520 rehearsal / 1,560 formal scored navigations, ~3 h 36 min / ~10 h 48 min')
  console.log('With all-matching-T (DIAGNOSTIC): 120 cells, 600 rehearsal / 1,800 formal scored navigations, ~4 h 09 min / ~12 h 28 min')
}

function command(file: string, args: string[]) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024 }).trim()
}

function inspectImage({ image, sha }: Config['images']['A']) {
  const [id, revision] = command('docker', ['image', 'inspect', '--format',
    '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', image]).split(' ')
  if (!/^sha256:[a-f0-9]{64}$/.test(id) || revision !== sha) throw new Error(`Unexpected image revision for ${image}`)
  return { id, revision }
}

export async function runStartupMatrix(args: string[]) {
  const [configPath, mode, rehearsalDir, extra] = args
  if (!configPath || extra || (mode === '--formal' ? !rehearsalDir :
      !['--rehearsal', '--check'].includes(mode) || rehearsalDir !== undefined)) {
    throw new Error('Usage: first-paint-startup-matrix.ts config.json --check | --rehearsal | --formal <rehearsal-dir>')
  }
  const config = startupMatrixConfig(readFileSync(configPath, 'utf8'))
  if (mode === '--check') {
    printPlan(config)
    return
  }
  if (mode !== '--rehearsal' && mode !== '--formal') throw new Error('Unexpected matrix mode')
  if (process.platform !== 'darwin') throw new Error('The #1367 matrix requires the Mac launcher')

  const { FUKULOW_HOST_BUSY: busy, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = process.env
  function claimHeld() {
    try {
      const claim = busy ? parseHostBusy(readFileSync(busy, 'utf8')) : null
      return claim?.jobs.length === 1 && !!job && claim.jobs[0] === job && claim.session === session
    } catch {
      return false
    }
  }
  if (!claimHeld()) throw new Error('Exclusive Mac launcher HOST-BUSY claim required')
  const { findForeign } = await import(pathToFileURL(resolve(config.hostGuard)).href) as {
    findForeign: (comm: string, args: string, self: number) => string[]
  }
  function hostFailures(duringCell = false) {
    const failures = claimHeld() ? [] : ['Mac launcher HOST-BUSY claim lost']
    try {
      const ps = (column: string) => command('ps', ['-ww', '-axo', `pid=,ppid=,${column}=`])
      failures.push(...findForeign(ps('comm'), ps('args'), process.pid))
      if (!command('pmset', ['-g', 'batt']).includes("'AC Power'")) failures.push('AC power missing')
      const [key, value] = STARTUP_WORKLOAD_LABEL.split('=')
      const containers = command('docker', ['ps', '--format', `{{.ID}} {{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.service"}} {{.Label "${key}"}}`])
      const own = (row: string) => {
        const [, project, service, label] = row.split(' ')
        return Object.values(STARTUP_PROJECTS).includes(project) && STARTUP_SERVICES.includes(service) && label === value
      }
      if (containers.split('\n').some((row) => row && !(duringCell && own(row)))) failures.push('Foreign container running')
    } catch (error) {
      failures.push(`Host guard check failed: ${String(error)}`)
    }
    return failures
  }

  const rehearsal = mode === '--rehearsal'
  if (rehearsal) console.log(STARTUP_REHEARSAL_LABEL)
  const rounds = rehearsal ? 1 : FORMAL_ROUNDS
  const planned = plannedStartupCells(config.tFaultModes)
  const order = startupMatrix(config.seed, rounds + MAX_VOID_ROUNDS + 1, planned).map((round) => round.map(startupCellId))
  const output = resolve(config.out)
  const attemptRoot = join(output, 'attempts')
  mkdirSync(output)
  mkdirSync(attemptRoot)
  const gate = fileURLToPath(new URL('./first-paint-startup-gate.ts', import.meta.url))
  function checkGate(directory: string) {
    execFileSync(process.execPath, [gate, '--reh', directory], { stdio: 'inherit' })
  }
  const images: Partial<Record<StartupArm, string>> = {}
  const imageRevisions: Partial<Record<StartupArm, string>> = {}
  const attempts: Parameters<Parameters<typeof runStartupSchedule>[0]['record']>[0][] = []
  let checks: ReturnType<typeof summarizeStartupCriteria> | undefined
  function record(outcome: 'RUNNING' | 'CHECKING_REHEARSAL' | 'COMPLETE' | 'INVALID', failure?: string) {
    writeFileSync(join(output, 'matrix.json'), JSON.stringify({
      mode, label: rehearsal ? STARTUP_REHEARSAL_LABEL : undefined, outcome, failure, startupFaultRevision: STARTUP_FAULT_REVISION, seed: config.seed, order, attempts,
      ...(rehearsal ? { rehearsalChecks: checks } : { criteria: checks }),
      makeUpPlacement: 'End of run. All members of each interleaved group are made up together.',
      tFaultModes: config.tFaultModes, ...(config.tFaultModes.includes('all-matching-T') ? { diagnostic: STARTUP_DIAGNOSTIC_LABEL } : {}),
      images, imageRevisions, pins: config.images, scoredRuns: SCORED_NAVIGATIONS, warmupRuns: STARTUP_WARMUPS,
    }, null, 2))
  }
  record('RUNNING')
  try {
    for (const arm of STARTUP_ARMS) {
      const { id, revision } = inspectImage(config.images[arm])
      images[arm] = id
      imageRevisions[arm] = revision
    }
    if (new Set(Object.values(images)).size !== STARTUP_ARMS.length) throw new Error('Expected four distinct image IDs')
    if (!rehearsal) {
      const directory = resolve(rehearsalDir!)
      const manifest = JSON.parse(readFileSync(join(directory, 'matrix.json'), 'utf8'))
      if (manifest?.outcome !== 'COMPLETE') throw new Error('Formal run requires a completed rehearsal')
      checkGate(directory)
      if (JSON.stringify(manifest.tFaultModes) !== JSON.stringify(config.tFaultModes)) {
        throw new Error('Rehearsal T fault modes differ')
      }
      for (const arm of STARTUP_ARMS) {
        if (manifest.pins[arm].sha !== config.images[arm].sha) throw new Error(`Rehearsal source pin differs for arm ${arm}`)
        if (manifest.images[arm] !== images[arm]) throw new Error(`Rehearsal image ID differs for arm ${arm}`)
      }
    }
    record('RUNNING')
    const runner = startupCellRunner({ attemptRoot, mode, pins: config.images, images, inspectImage: (pin) => inspectImage(pin).id, hostFailures: () => hostFailures(true) })
    const selected = await runStartupSchedule({
      seed: config.seed, rounds, planned, guard: () => hostFailures(),
      settle: () => settleStartupLoad({ readLoad1: () => loadavg()[0], now: () => performance.now(), sleep }),
      record(round) {
        attempts.push(round)
        record('RUNNING')
      },
      ...runner,
    })
    if (rehearsal) {
      for (const [id, { reports }] of Object.entries(selected)) {
        if (reports.length !== 1) continue
        const dir = join(output, id)
        symlinkSync(relative(output, dirname(reports[0])), dir, 'dir')
      }
    }
    const summary = summarizeStartupMatrix(selected, rehearsal, planned).map((cell) => ({
      ...cell, reports: selected[cell.id].reports.map((report) => relative(output, report)),
    }))
    checks = summarizeStartupCriteria(summary, rehearsal)
    writeFileSync(join(output, 'summary.json'), JSON.stringify(summary, null, 2))
    writeFileSync(join(output, 'summary.md'), renderStartupSummary(summary, rehearsal))
    if (rehearsal) {
      record('CHECKING_REHEARSAL')
      checkGate(output)
    }
    record('COMPLETE')
  } catch (error) {
    record('INVALID', String(error))
    throw error
  }
}

if (import.meta.main) await runStartupMatrix(process.argv.slice(2))
