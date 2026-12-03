// Run under the Mac launcher after the applicable go.
// node web/scripts/first-paint-startup-matrix.ts config.json --rehearsal
// node web/scripts/first-paint-startup-matrix.ts config.json --formal <rehearsal-dir>
// Config supplies out, seed (uint32), hostGuard (#955 runner with findForeign), and images.A/B (image, sha).
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseHostBusy } from '../../load/launcher/host-busy.ts'
import { checkStartupFaultReport } from './first-paint-eligibility.ts'
import { SCORED_NAVIGATIONS, STARTUP_FAULT_REVISION, STARTUP_WARMUPS, type StartupAttempt } from './first-paint-startup-cells.ts'
import { FORMAL_ROUNDS, MAX_VOID_ROUNDS, STARTUP_BASELINE_SHA, runStartupSchedule, settleStartupLoad, startupCellId,
  startupCellKey, startupCells, startupMatrix } from './first-paint-startup-schedule.ts'
import { parseStartupFault } from './first-paint-startup-fault.ts'
import { sameFault } from './first-paint-startup-treatment.ts'
import { summarizeStartupMatrix } from './first-paint-startup-summary.ts'

const project = 'fukulow-fp1173'
type Config = {
  out: string
  seed: number
  hostGuard: string
  images: Record<'A' | 'B', { image: string; sha: string }>
}

function command(file: string, args: string[]) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024 }).trim()
}

function inspectImage({ image, sha }: Config['images']['A']) {
  const [id, revision] = command('docker', ['image', 'inspect', '--format',
    '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', image]).split(' ')
  if (!/^sha256:[a-f0-9]{64}$/.test(id) || revision !== sha) throw new Error(`Unexpected image revision for ${image}`)
  return id
}

export async function runStartupMatrix(args: string[]) {
  const [configPath, mode, rehearsalDir, extra] = args
  if (!configPath || extra || (mode === '--rehearsal' ? rehearsalDir !== undefined : mode !== '--formal' || !rehearsalDir)) {
    throw new Error('Usage: first-paint-startup-matrix.ts config.json --rehearsal | --formal <rehearsal-dir>')
  }
  if (process.platform !== 'darwin') throw new Error('The #1173 matrix requires the Mac launcher')
  const config: Config = JSON.parse(readFileSync(configPath, 'utf8'))
  if (!Number.isInteger(config.seed) || config.seed < 0 || config.seed > 0xffff_ffff) throw new Error('Expected a uint32 shuffle seed')
  if (config.images.B.sha !== STARTUP_BASELINE_SHA || !/^[a-f0-9]{40}$/.test(config.images.A.sha)) throw new Error('Unexpected source pins')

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
      const containers = command('docker', ['ps', '--format', '{{.ID}} {{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.service"}}'])
      const own = new RegExp(`^\\S+ ${project} (app|db|caddy|migrate)$`)
      if (containers.split('\n').some((row) => row && !(duringCell && own.test(row)))) failures.push('Foreign container running')
    } catch (error) {
      failures.push(`Host guard check failed: ${String(error)}`)
    }
    return failures
  }

  const rehearsal = mode === '--rehearsal'
  const rounds = rehearsal ? 1 : FORMAL_ROUNDS
  const order = startupMatrix(config.seed, rounds + MAX_VOID_ROUNDS + 1).map((round) => round.map(startupCellId))
  const output = resolve(config.out)
  const attemptRoot = join(output, 'attempts')
  mkdirSync(output)
  mkdirSync(attemptRoot)
  const gate = fileURLToPath(new URL('./first-paint-startup-gate.sh', import.meta.url))
  function checkGate(directory: string) {
    execFileSync(gate, ['--reh', directory, '--expect', String(startupCells.length)], { stdio: 'inherit' })
  }
  const images: Partial<Record<'A' | 'B', string>> = {}
  const attempts: Parameters<Parameters<typeof runStartupSchedule>[0]['record']>[0][] = []
  function record(outcome: 'RUNNING' | 'CHECKING_REHEARSAL' | 'COMPLETE' | 'INVALID', failure?: string) {
    writeFileSync(join(output, 'matrix.json'), JSON.stringify({
      mode, outcome, failure, startupFaultRevision: STARTUP_FAULT_REVISION, seed: config.seed, order, attempts,
      makeUpPlacement: 'End of run, without interleaved B/F0 controls',
      images, pins: config.images, scoredRuns: SCORED_NAVIGATIONS, warmupRuns: STARTUP_WARMUPS,
    }, null, 2))
  }
  record('RUNNING')
  try {
    images.B = inspectImage(config.images.B)
    images.A = inspectImage(config.images.A)
    if (!rehearsal) {
      const directory = resolve(rehearsalDir!)
      const manifest = JSON.parse(readFileSync(join(directory, 'matrix.json'), 'utf8'))
      if (manifest?.outcome !== 'COMPLETE') throw new Error('Formal run requires a completed rehearsal')
      checkGate(directory)
      for (const arm of ['A', 'B'] as const) {
        if (manifest.pins[arm].sha !== config.images[arm].sha) throw new Error(`Rehearsal source pin differs for arm ${arm}`)
        if (manifest.images[arm] !== images[arm]) throw new Error(`Rehearsal image ID differs for arm ${arm}`)
      }
    }
    record('RUNNING')
    const harness = fileURLToPath(new URL('./first-paint.ts', import.meta.url))
    const cwd = fileURLToPath(new URL('../..', import.meta.url))
    const selected = await runStartupSchedule({
      seed: config.seed, rounds, guard: () => hostFailures(),
      settle: () => settleStartupLoad({ readLoad1: () => loadavg()[0], now: () => performance.now(), sleep }),
      record(round) {
        attempts.push(round)
        record('RUNNING')
      },
      async runCell(cell, round, failures) {
        const out = join(attemptRoot, `r${round}-${startupCellId(cell)}`)
        mkdirSync(out)
        const pin = config.images[cell.arm]
        if (inspectImage(pin) !== images[cell.arm]) throw new Error(`Image changed for arm ${cell.arm}`)
        const log = openSync(join(out, 'run.log'), 'wx')
        let inCellLoad1Max = loadavg()[0]
        const poll = setInterval(() => {
          inCellLoad1Max = Math.max(inCellLoad1Max, loadavg()[0])
          for (const failure of hostFailures(true)) if (!failures.includes(failure)) failures.push(failure)
        }, 5_000)
        let code: number | null
        try {
          code = await new Promise<number | null>((resolveChild, reject) => {
            const child = spawn(process.execPath, [harness], { cwd, stdio: ['ignore', log, log], env: {
              ...process.env, FIRST_PAINT_EXTERNAL: '0', FIRST_PAINT_DOMAIN: 'localhost', FIRST_PAINT_PROJECT: project,
              FIRST_PAINT_OUT: out, FIRST_PAINT_IMAGE: images[cell.arm], FIRST_PAINT_SOURCE_SHA: '', FIRST_PAINT_IMAGE_DIGEST: images[cell.arm],
              FIRST_PAINT_RTT_MS: '', FIRST_PAINT_WARMUP: String(STARTUP_WARMUPS), FIRST_PAINT_RUNS: String(SCORED_NAVIGATIONS),
              FIRST_PAINT_SCENARIO: cell.path, FIRST_PAINT_STARTUP_ARM: cell.arm,
              FIRST_PAINT_STARTUP_PROFILE: cell.profile, FIRST_PAINT_STARTUP_FAULT: cell.fault,
            } })
            child.once('error', reject)
            child.once('exit', resolveChild)
          })
        } finally {
          clearInterval(poll)
          closeSync(log)
        }
        if (inspectImage(pin) !== images[cell.arm]) throw new Error(`Image changed for arm ${cell.arm}`)
        if (code !== 0) return { runs: [], failure: `Round ${round}: cell harness exited ${code}; see run.log`, inCellLoad1Max }
        const report = join(out, 'results.json')
        const result = JSON.parse(readFileSync(report, 'utf8'))
        if (result.sourceSha !== pin.sha || result.imageDigest !== images[cell.arm]) {
          throw new Error(`Image provenance changed for arm ${cell.arm}`)
        }
        const reportFailures = checkStartupFaultReport(result, false)
        if (reportFailures.length) throw new Error(reportFailures.join('\n'))
        const runs: StartupAttempt[] | undefined = result.rawCells[startupCellKey(cell)]
        if (!runs || result.arm !== cell.arm || !sameFault(result.startupFault, parseStartupFault(cell.fault)!)) {
          throw new Error(`Report identifies a different startup cell from ${startupCellId(cell)}`)
        }
        return { runs, report, inCellLoad1Max }
      },
    })
    if (rehearsal) {
      for (const [id, { reports }] of Object.entries(selected)) {
        if (reports.length !== 1) continue
        const dir = join(output, id)
        symlinkSync(relative(output, dirname(reports[0])), dir, 'dir')
      }
      record('CHECKING_REHEARSAL')
      checkGate(output)
    }
    const summary = summarizeStartupMatrix(selected, rehearsal).map((cell) => ({
      ...cell, reports: selected[cell.id].reports.map((report) => relative(output, report)),
    }))
    writeFileSync(join(output, 'summary.json'), JSON.stringify(summary, null, 2))
    record('COMPLETE')
  } catch (error) {
    record('INVALID', String(error))
    throw error
  }
}

if (import.meta.main) await runStartupMatrix(process.argv.slice(2))
