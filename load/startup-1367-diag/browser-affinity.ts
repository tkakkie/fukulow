import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { allowedCpus, cpuList } from '../harness-core/cpusets.ts'

export type BrowserProcess = { pid: number; parent: number; group: number }
export type AffinityReaders = {
  processes: () => BrowserProcess[]
  threads: (pid: number) => number[]
  status: (pid: number, thread: number) => string
}

export const linuxAffinityReaders: AffinityReaders = {
  processes: () => execFileSync('ps', ['-Ao', 'pid=,ppid=,pgid=,state='], {
    encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL',
  }).trim().split('\n').flatMap(line => {
    const [pid, parent, group, state] = line.trim().split(/\s+/)
    return state && !/^[ZX]/.test(state) ? [{ pid: Number(pid), parent: Number(parent), group: Number(group) }] : []
  }),
  threads: pid => readdirSync(`/proc/${pid}/task`).map(Number),
  status: (pid, thread) => readFileSync(`/proc/${pid}/task/${thread}/status`, 'utf8'),
}

export function verifyChromiumAffinity(root: number, cpus: number[], read = linuxAffinityReaders) {
  const processes = read.processes()
  const browser = processes.find(row => row.pid === root && row.group === root)
  if (!browser) throw new Error(`Chromium group leader ${root} is missing`)
  const owned = new Set(processes.filter(row => row.group === root).map(row => row.pid))
  // Include descendants even if a Chromium helper creates a group of its own.
  for (let count = 0; count !== owned.size; ) {
    count = owned.size
    for (const { pid, parent } of processes) if (owned.has(parent)) owned.add(pid)
  }
  const expected = cpuList(cpus)
  const disappeared = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')
  for (const pid of owned) {
    let threads: number[]
    try { threads = read.threads(pid) }
    catch (error) { if (pid !== root && disappeared(error)) continue; throw error }
    if (!threads.includes(pid)) throw new Error(`Chromium process ${pid} has no readable leader thread`)
    for (const thread of threads) {
      let actual: string
      try { actual = cpuList(allowedCpus(read.status(pid, thread))) }
      catch (error) { if (thread !== root && disappeared(error)) continue; throw error }
      if (actual !== expected) {
        throw new Error(`Chromium CPU placement mismatch for PID ${pid} thread ${thread}: expected ${expected}, got ${actual}`)
      }
    }
  }
}

export function monitorChromiumAffinity(verify: () => void, invalidate: (error: unknown) => void, intervalMs = 5_000) {
  verify()
  const timer = setInterval(() => {
    try { verify() }
    catch (error) { clearInterval(timer); invalidate(error) }
  }, intervalMs)
  return () => clearInterval(timer)
}
