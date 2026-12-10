import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { verifyChromiumAffinity } from '../../load/startup-1367-diag/browser-affinity.ts'
import { startupCgroup } from '../../load/startup-1367-diag/startup-scope.ts'

export type AffinityBoundary = 'after-launch' | 'page-setup' | 'after-capture' | 'before-close'
export type VerifyStartupAffinity = (boundary?: AffinityBoundary, run?: number) => Promise<void>
export const affinityReceiptFile = 'chromium-affinity.jsonl'
export const injectedAffinityFailure = 'Chromium scope CPU placement mismatch: expected 1,3,5,9,11,13, got 0'

export function recordStartupAffinity(output: string, boundary: AffinityBoundary, run: number | undefined,
  leader: number, owner: string, cpus: number[], inject: boolean, verify = verifyChromiumAffinity,
  read = (path: string) => readFileSync(path, 'utf8'), list = (path: string) => readdirSync(path)) {
  const scope = startupCgroup(owner)
  const cpusetPath = `/sys/fs/cgroup${scope}/cpuset.cpus.effective`
  const processes = new Set<string>()
  let threadCount = 0
  let effectiveCpus = ''
  const narrowedThreads = verify(leader, owner, cpus, {
    list,
    read(path) {
      const value = path === cpusetPath && inject ? '0\n' : read(path)
      if (path === cpusetPath) effectiveCpus = value.trim()
      const thread = /^\/proc\/(\d+)\/task\/\d+\/status$/.exec(path)
      if (thread) {
        processes.add(thread[1])
        threadCount++
      }
      return value
    },
  })
  if (!processes.has(String(leader)) || !effectiveCpus) throw new Error('Incomplete Chromium affinity scan')
  appendFileSync(join(output, affinityReceiptFile), JSON.stringify({
    owner, scope, boundary, run, worker: process.pid, leader, effectiveCpus,
    processCount: processes.size, threadCount, narrowedThreads,
  }) + '\n')
}
