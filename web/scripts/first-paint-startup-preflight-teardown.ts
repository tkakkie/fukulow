import { randomUUID } from 'node:crypto'
import { linkSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseHostBusy } from '../../load/launcher/host-busy.ts'
import { parseProcessStat } from '../../load/reactions-629/linux-process-cpu.ts'
import { ownerFilter, teardownPath, type StartupOwnership, type Teardown } from '../../load/startup-1367-diag/ownership.ts'
import { startupCgroup } from '../../load/startup-1367-diag/startup-scope.ts'
import { startupProcesses } from '../../load/startup-1367-diag/stop-processes.ts'
import { teardownStartup } from '../../load/startup-1367-diag/teardown.ts'

export type StartupDocker = (args: string[], timeout?: number) => string
export const startupJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const read = (path: string) => readFileSync(path, 'utf8')
const gone = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')

export function readStartupTeardown(directory: string) {
  const status = startupJson(teardownPath(directory)) as Teardown
  if (!/^[0-9a-f-]{36}$/.test(status.owner) || typeof status.confirmed !== 'boolean' || !status.reason) {
    throw new Error('Invalid startup teardown status')
  }
  return status
}

export function startupScopePids(owner: string, readProc = read) {
  try {
    return readProc(`/sys/fs/cgroup${startupCgroup(owner)}/cgroup.procs`).trim().split(/\s+/).filter(Boolean).map(pid => {
      if (!/^\d+$/.test(pid) || !Number.isSafeInteger(Number(pid)) || Number(pid) < 2) throw new Error('Invalid scope PID')
      return Number(pid)
    })
  } catch (error) {
    if (gone(error)) return []
    throw error
  }
}

export function startupOwnedResources(owner: string, docker: StartupDocker) {
  const list = (...args: string[]) => docker([...args, '--filter', `label=${ownerFilter(owner)}`]).trim().split(/\s+/).filter(Boolean)
  return { containers: list('ps', '-aq'), networks: list('network', 'ls', '-q'), volumes: list('volume', 'ls', '-q') }
}

export function startupCleanupEvidence(owner: string, docker: StartupDocker) {
  const scopePids = startupScopePids(owner)
  const resources = startupOwnedResources(owner, docker)
  return { scope: startupCgroup(owner), scopePids, ...resources,
    empty: scopePids.length === 0 && Object.values(resources).every(ids => ids.length === 0) }
}

function processIdentity(pid: number, readProc = read) {
  const raw = readProc(`/proc/${pid}/stat`)
  const identity = parseProcessStat(raw)
  const [state, , pgid] = raw.slice(raw.lastIndexOf(') ') + 2).split(/\s+/)
  const group = Number(pgid)
  if (identity.pid !== pid || !Number.isSafeInteger(group) || group < 2) throw new Error('Invalid process group identity')
  return { ...identity, group, state }
}

export function startupSignalTargets(launcher: number, status: Teardown, matrixPid: number, workerPid: number) {
  const pending = /^matrix group (\d+) started; teardown is pending$/.exec(status.reason)
  if (status.confirmed || !pending) throw new Error('Expected a live startup supervisor with pending teardown')
  const matrixGroup = Number(pending[1])
  const matrixProcess = processIdentity(matrixGroup)
  const supervisor = processIdentity(matrixProcess.parent)
  const pids = startupScopePids(status.owner)
  if (supervisor.parent !== launcher || matrixProcess.group !== matrixGroup || !pids.includes(matrixPid) || !pids.includes(workerPid) ||
      !read(`/proc/${supervisor.pid}/cmdline`).split('\0')[1]?.endsWith('/load/launcher/startup-supervisor.ts')) {
    throw new Error('Startup smoke signal targets do not match the launcher and scope')
  }
  const groups = new Set([supervisor.group, matrixGroup])
  for (const pid of pids) {
    try { groups.add(processIdentity(pid).group) }
    catch (error) { if (!gone(error)) throw error }
  }
  return { supervisor, matrixProcess, groups: [...groups] }
}

export function signalStartupSupervisor(supervisor: ReturnType<typeof processIdentity>) {
  const current = processIdentity(supervisor.pid)
  if (current.start !== supervisor.start || current.parent !== supervisor.parent || current.group !== supervisor.group ||
      !process.kill(supervisor.pid, 'SIGKILL')) {
    throw new Error('Could not signal the owned startup supervisor')
  }
}

export function startupKillSurvivors(owner: string, matrix: ReturnType<typeof processIdentity>, readProc = read) {
  const scopePids = startupScopePids(owner, readProc)
  let matrixPid: number | null = null
  try {
    const current = processIdentity(matrix.pid, readProc)
    if (current.start === matrix.start && current.group === matrix.group && current.state !== 'Z' && current.state !== 'X') {
      matrixPid = current.pid
    }
  } catch (error) {
    if (!gone(error)) throw error
  }
  return { scopePids, matrixPid }
}

function groupExists(group: number) {
  try { return process.kill(-group, 0) }
  catch (error) { if (gone(error)) return false; throw error }
}

export async function recoverStartupSmokeClaim(options: {
  busy: string; claim: string; ownership: StartupOwnership; targets: ReturnType<typeof startupSignalTargets>; docker: StartupDocker
}) {
  const { busy, claim, ownership, targets, docker } = options
  function assertClaim() {
    if (parseHostBusy(claim)?.session !== ownership.owner || read(busy) !== claim) {
      throw new Error('The disposable HOST-BUSY claim changed before recovery')
    }
  }
  assertClaim()
  const matrixExited = () => {
    try { return processIdentity(targets.matrixProcess.pid).start !== targets.matrixProcess.start }
    catch (error) { if (gone(error)) return true; throw error }
  }
  const processes = startupProcesses(ownership, targets.matrixProcess.group, matrixExited)
  const problems = await teardownStartup(ownership.owner, {
    processes: signal => { assertClaim(); return processes(signal) },
    docker: (args, timeout) => { assertClaim(); return docker(args, timeout) },
    pause: sleep,
  })
  const cleanup = startupCleanupEvidence(ownership.owner, docker)
  const survivingGroups = targets.groups.filter(groupExists)
  return { ...cleanup, survivingGroups, problems, confirmed: cleanup.empty && !survivingGroups.length && !problems.length }
}

export function releaseStartupSmokeClaim(busy: string, claim: string, owner: string, confirmed: boolean,
  move: (from: string, to: string) => void = renameSync) {
  if (!confirmed || parseHostBusy(claim)?.session !== owner || read(busy) !== claim) {
    throw new Error('Disposable startup cleanup unconfirmed or claim changed; HOST-BUSY kept')
  }
  const tombstone = `${busy}.release-${randomUUID()}`
  move(busy, tombstone)
  try {
    if (read(tombstone) !== claim) throw new Error('Disposable startup claim changed during release. HOST-BUSY kept')
  } catch (error) {
    // Restore without overwriting a claim acquired after the move.
    try { linkSync(tombstone, busy) }
    catch (cause) { throw new Error(`Could not restore HOST-BUSY. Claim retained at ${tombstone}`, { cause }) }
    unlinkSync(tombstone)
    throw error
  }
  unlinkSync(tombstone)
}

export function startupLauncherTeardown(chain: string, job: string, status: Teardown, confirmed: boolean, busy: string) {
  const session = startupJson(join(chain, 'session.json'))
  const log = read(join(chain, 'chain.log'))
  const expected = confirmed ? 'released' : 'kept'
  if (status.confirmed !== confirmed || session.id !== status.owner || session.hostBusy !== expected ||
      !session.jobs?.some((entry: { name: string }) => entry.name === job) || !log.includes(`HOST-BUSY ${expected}`) ||
      (!confirmed && parseHostBusy(read(busy))?.session !== status.owner)) {
    throw new Error(`Expected teardown confirmed=${confirmed} and HOST-BUSY ${expected}`)
  }
  return { ...status, hostBusy: session.hostBusy, launcherReason: session.reason }
}
