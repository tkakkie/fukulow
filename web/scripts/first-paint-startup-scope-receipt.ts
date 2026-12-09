import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cpuList } from '../../load/harness-core/cpusets.ts'
import { sets796 } from '../../load/harness-core/frequency-layout.ts'
import { startupCgroup } from '../../load/startup-1367-diag/startup-scope.ts'
import { startupClientPlacement } from './first-paint-startup-placement.ts'

export function recordStartupScope(output: string, owner: string, read = (path: string) => readFileSync(path, 'utf8')) {
  const pid = process.pid
  const scope = startupCgroup(owner)
  const cgroup = read(`/proc/${pid}/cgroup`).trim()
  const effectiveCpus = read(`/sys/fs/cgroup${scope}/cpuset.cpus.effective`).trim()
  const receipt = { owner, pid, cgroup, scope, effectiveCpus }
  writeFileSync(join(output, 'scope.json'), JSON.stringify(receipt))
  if (cgroup !== `0::${scope}` || effectiveCpus !== cpuList(sets796.client)) {
    throw new Error('Matrix scope or effective CPUs differ from the owned #796 client scope')
  }
  writeFileSync(join(output, 'client-placement.json'), JSON.stringify(startupClientPlacement(read), null, 2))
  return receipt
}
