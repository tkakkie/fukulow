import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { measurementSlice } from '../harness-core/frequency-layout.ts'
import { browserMarker, browserReceipts, type StartupOwnership } from './ownership.ts'

export function startupScope(owner: string) {
  return `fukulow668-fp1367-${owner}.scope`
}

export function startupCommand(argv: string[], owner: string) {
  if (process.platform !== 'linux') return argv
  const unit = argv.findIndex(arg => arg.startsWith('--unit='))
  if (argv[0] !== 'systemd-run' || !argv.includes('--scope') || unit < 0) {
    throw new Error('Linux startup matrix needs its own systemd scope')
  }
  return argv.map((arg, index) => index === unit ? `--unit=${startupScope(owner)}` : arg)
}

function macProcesses() {
  const rows = execFileSync('ps', ['-ww', '-x', '-o', 'pid=,pgid=,state=,lstart=,comm='], {
    encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C' },
  }).split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line)
    return m && !/^[ZX]/.test(m[3]) ? [{ pid: Number(m[1]), group: Number(m[2]), started: m[4], executable: m[5] }] : []
  })
  if (!rows.some(row => row.pid === process.pid)) throw new Error('macOS process inventory is unreadable')
  return rows
}

function hasBrowserMarker(pid: number, marker: string) {
  const argv = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'args='], {
    encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  return argv.split(/\s+/).includes(marker)
}

function linuxScopePids(owner: string) {
  const group = join('/', measurementSlice, startupScope(owner))
  try {
    return readFileSync(join('/sys/fs/cgroup', group, 'cgroup.procs'), 'utf8').trim().split(/\s+/).filter(Boolean).map(Number)
      .filter(pid => {
        try { return readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim() === `0::${group}` }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
      })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function signalProcess(pid: number, signal: NodeJS.Signals | 0) {
  try { process.kill(pid, signal); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}

export function startupProcesses(ownership: StartupOwnership, matrixGroup: number | undefined) {
  const marker = browserMarker(ownership.owner)
  const observed = new Map<number, Set<string>>()
  let matrixAlive = matrixGroup !== undefined

  return (signal: NodeJS.Signals | 0) => {
    const remaining: string[] = []
    if (process.platform === 'linux') {
      if (matrixAlive && matrixGroup) {
        matrixAlive = signalProcess(-matrixGroup, signal)
        if (matrixAlive) remaining.push(`matrix group ${matrixGroup}`)
      }
      for (const pid of linuxScopePids(ownership.owner)) {
        if (signalProcess(pid, signal)) remaining.push(`matrix scope PID ${pid}`)
      }
      return remaining
    }

    const rows = macProcesses()
    const receiptGroups = browserReceipts(ownership.directory).map(({ pid }) => pid)
    const groups = new Set([...receiptGroups, ...observed.keys()])
    if (matrixAlive && matrixGroup) groups.add(matrixGroup)
    for (const group of groups) {
      const members = rows.filter(row => row.group === group)
      if (!members.length) {
        observed.delete(group)
        if (group === matrixGroup) matrixAlive = false
        continue
      }
      const previous = observed.get(group)
      const identities = new Set(members.map(row => `${row.pid} ${row.started}`))
      const leader = members.find(row => row.pid === group)
      const sameGroup = (previous ? [...identities].some(identity => previous.has(identity)) : group === matrixGroup && matrixAlive) ||
        (leader?.executable.endsWith('/chrome-headless-shell') && hasBrowserMarker(group, marker))
      if (!sameGroup) {
        remaining.push(`unconfirmed Chromium group ${group}`)
        continue
      }
      observed.set(group, identities)
      if (signalProcess(-group, signal)) remaining.push(`process group ${group}`)
    }
    return remaining
  }
}
