import { readFileSync } from 'node:fs'
import { macBrowserGroup, macProcesses } from './mac-browser-processes.ts'
import { browserMarker, browserReceiptPaths, readBrowserReceipt, type StartupOwnership } from './ownership.ts'
import { startupCgroup } from './startup-scope.ts'

const readFile = (path: string) => readFileSync(path, 'utf8')
const gone = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')

function linuxScopePids(owner: string, read: typeof readFile) {
  const group = startupCgroup(owner)
  try {
    return [...new Set(read(`/sys/fs/cgroup${group}/cgroup.procs`).trim().split(/\s+/).filter(Boolean).map(Number))]
      .filter(pid => {
        try { return read(`/proc/${pid}/cgroup`).trim() === `0::${group}` }
        catch (error) { if (gone(error)) return false; throw error }
      })
  } catch (error) {
    if (gone(error)) return []
    throw error
  }
}

const processIO = { platform: process.platform, readFile, macProcesses, kill: process.kill }
export function startupProcesses(ownership: StartupOwnership, matrixGroup: number, matrixExited: () => boolean, io = processIO) {
  const marker = browserMarker(ownership.owner)
  let matrixGroupGone = false
  // Remember verified members so a helper that outlives the leader stays attributable.
  const tracked = new Map<number, ReturnType<typeof macProcesses>>()

  return (signal: NodeJS.Signals | 0) => {
    const remaining: string[] = []
    function signalProcess(pid: number, description: string) {
      try {
        io.kill(pid, signal)
        remaining.push(description)
        return true
      } catch (error) {
        if (gone(error)) return false
        remaining.push(`${description}: ${String(error)}`)
        return true
      }
    }

    if (io.platform === 'linux') {
      if (!matrixGroupGone && !matrixExited()) {
        matrixGroupGone = !signalProcess(-matrixGroup, `matrix group ${matrixGroup}`)
      }
      for (const pid of linuxScopePids(ownership.owner, io.readFile)) {
        signalProcess(pid, `matrix scope PID ${pid}`)
      }
      return remaining
    }

    const rows = io.macProcesses()
    const matrixMembers = rows.filter(row => row.group === matrixGroup)
    if (!matrixGroupGone) {
      // A leader with this PID after the supervised child exited belongs to a new generation.
      matrixGroupGone = !matrixMembers.length || (matrixExited() && rows.some(row => row.pid === matrixGroup))
      if (!matrixGroupGone) matrixGroupGone = !signalProcess(-matrixGroup, `matrix group ${matrixGroup}`)
    }
    const confirmed = new Set<number>()
    for (const path of browserReceiptPaths(ownership.directory)) {
      try {
        const receipt = readBrowserReceipt(path)
        if (macBrowserGroup(rows, receipt, marker).length) confirmed.add(receipt.pid)
      } catch (error) {
        if (!gone(error)) remaining.push(`Chromium group receipt ${path}: ${String(error)}`)
      }
    }
    for (const group of new Set([...confirmed, ...tracked.keys()])) {
      const previous = tracked.get(group)
      const members = rows.filter(row => row.group === group)
      const stillTracked = previous && members.some(row => previous.some(old => row.pid === old.pid && row.started === old.started))
      if ((confirmed.has(group) || stillTracked) && signalProcess(-group, `Chromium group ${group}`)) tracked.set(group, members)
      else tracked.delete(group)
    }
    return remaining
  }
}
