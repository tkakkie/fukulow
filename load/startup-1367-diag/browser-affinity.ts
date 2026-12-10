import { readFileSync, readdirSync } from 'node:fs'
import { allowedCpus, cpuList, parseCpuList } from '../harness-core/cpusets.ts'
import { startupCgroup } from './startup-scope.ts'

const proc = {
  read: (path: string) => readFileSync(path, 'utf8'),
  list: (path: string) => readdirSync(path),
}
const vanished = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')

export function verifyChromiumAffinity(root: number, owner: string, cpus: number[], io = proc) {
  const scope = `/sys/fs/cgroup${startupCgroup(owner)}`
  const expected = cpuList(cpus)
  const effective = cpuList(parseCpuList(io.read(`${scope}/cpuset.cpus.effective`).trim()))
  if (effective !== expected) throw new Error(`Chromium scope CPU placement mismatch: expected ${expected}, got ${effective}`)
  const pids = new Set(io.read(`${scope}/cgroup.procs`).trim().split(/\s+/).map(Number))
  if (!pids.has(root)) throw new Error(`Chromium group leader ${root} is missing from the client scope`)
  const narrowedThreads: { pid: number; thread: number; cpus: string }[] = []
  for (const pid of pids) {
    const task = `/proc/${pid}/task`
    let threads: string[]
    try { threads = io.list(task) }
    catch (error) { if (pid !== root && vanished(error)) continue; throw error }
    if (!threads.includes(String(pid))) throw new Error(`Process ${pid} has no readable leader thread`)
    for (const entry of threads) {
      const thread = Number(entry)
      let allowed: number[]
      try {
        const status = io.read(`${task}/${entry}/status`)
        allowed = /^Cpus_allowed_list:[ \t\r]*$/m.test(status) ? [] : allowedCpus(status)
      }
      catch (error) { if (thread !== root && vanished(error)) continue; throw error }
      const actual = cpuList(allowed)
      if (actual === expected) continue
      const leader = thread === pid
      if (leader || !allowed.length || allowed.some(cpu => !cpus.includes(cpu))) {
        throw new Error(`Chromium CPU placement mismatch for PID ${pid} thread ${thread}: expected ${leader ? '' : 'a non-empty subset of '}${expected}, got ${actual || '(empty)'}`)
      }
      narrowedThreads.push({ pid, thread, cpus: actual })
    }
  }
  return narrowedThreads
}
