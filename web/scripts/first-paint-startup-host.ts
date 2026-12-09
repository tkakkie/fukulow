import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parseHostBusy } from '../../load/launcher/host-busy.ts'
import { cpus796, measurementSlice, sets796 } from '../../load/harness-core/frequency-layout.ts'
import { linuxPowerSettings, linuxPowerViolations } from '../../load/reactions-629/ubuntu-power.ts'
import { STARTUP_PROJECTS, STARTUP_SERVICES, STARTUP_WORKLOAD_LABEL } from './first-paint-startup-plan.ts'
import { linuxForeignWorkers } from './first-paint-startup-linux-processes.ts'
import { startupClientPlacement } from './first-paint-startup-placement.ts'

function command(file: string, args: string[]) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 15_000, maxBuffer: 64 * 1024 * 1024 }).trim()
}

type StartupHost = { platform: 'darwin' } |
  { platform: 'linux'; placement: { slice: string; client: number[]; server: number[] } }

export function matchesStartupHost(previous: unknown, current: StartupHost) {
  // Rehearsals predating the host record were Mac-only.
  return isDeepStrictEqual(previous === undefined ? { platform: 'darwin' } : previous, current)
}

function claimHeld() {
  const { FUKULOW_HOST_BUSY: busy, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = process.env
  try {
    const claim = busy ? parseHostBusy(readFileSync(busy, 'utf8')) : null
    return claim?.jobs.length === 1 && !!job && claim.jobs[0] === job && claim.session === session
  } catch {
    return false
  }
}

function containerFailures(duringCell: boolean, linux: boolean, projects: readonly string[], workloadLabel: string) {
  const [key, value] = workloadLabel.split('=')
  const rows = command('docker', ['ps', '--format', `{{.ID}} {{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.service"}} {{.Label "${key}"}}`])
  const own = (row: string) => {
    const [id, project, service, label, ...extra] = row.split(' ')
    if (linux && (!/^[a-f0-9]{12,64}$/.test(id) || extra.length)) return false
    return projects.includes(project) && STARTUP_SERVICES.includes(service) && label === value
  }
  return rows.split('\n').some((row) => row && !(duringCell && own(row))) ? ['Foreign container running'] : []
}

async function macChecks(path: string) {
  const { findForeign } = await import(pathToFileURL(resolve(path)).href) as {
    findForeign: (comm: string, args: string, self: number) => string[]
  }
  return (failures: string[]) => {
    const ps = (column: string) => command('ps', ['-ww', '-axo', `pid=,ppid=,${column}=`])
    failures.push(...findForeign(ps('comm'), ps('args'), process.pid))
    if (!command('pmset', ['-g', 'batt']).includes("'AC Power'")) failures.push('AC power missing')
  }
}

function linuxChecks(failures: string[]) {
  startupClientPlacement()
  const power = linuxPowerSettings()
  failures.push(
    ...linuxForeignWorkers(process.pid, true),
    ...(power.logicalCpus === cpus796.length ? [] : ['CPU count differs from #796']),
    ...linuxPowerViolations(power),
  )
}

export async function startupHostGuard(path: string, scope?: { projects: () => readonly string[]; workloadLabel: string }) {
  const platform = process.platform
  if (platform !== 'darwin' && platform !== 'linux') throw new Error('The #1367 matrix requires macOS or Linux')
  if ((platform === 'linux') !== (path === 'linux')) throw new Error('Linux requires hostGuard "linux", macOS requires a host guard path')
  const launcher = platform === 'darwin' ? 'Mac launcher' : 'Linux launcher'
  if (!claimHeld()) throw new Error(`Exclusive ${launcher} HOST-BUSY claim required`)
  const checks = platform === 'darwin' ? await macChecks(path) : linuxChecks
  const host: StartupHost = platform === 'darwin' ? { platform } :
    { platform, placement: { slice: measurementSlice, client: sets796.client, server: sets796.server } }
  return {
    host,
    failures(duringCell = false) {
      const failures = claimHeld() ? [] : [`${launcher} HOST-BUSY claim lost`]
      try {
        checks(failures)
        failures.push(...containerFailures(duringCell, platform === 'linux', scope?.projects() ?? Object.values(STARTUP_PROJECTS),
          scope?.workloadLabel ?? STARTUP_WORKLOAD_LABEL))
      } catch (error) {
        failures.push(`Host guard check failed: ${String(error)}`)
      }
      return failures
    },
  }
}
