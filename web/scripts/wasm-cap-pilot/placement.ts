import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allowedCpus, cpuList, parseCpuList } from '../../../load/harness-core/cpusets.ts'
import { measurementSlice, sets796 } from '../../../load/harness-core/frequency-layout.ts'
import { appendRecord, stamp } from './artifacts.ts'
import { parentImage, parentImageId, workloadLabel } from './plan.ts'

export const wrongMaskExit = 42
export class WrongCpuMask extends Error {}

const read = (path: string) => readFileSync(path, 'utf8')
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ESRCH'

export function cpuSnapshot(proc: string) {
  const stat = read(`${proc}/stat`)
  const lastCpu = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[36])
  let migrations: number | undefined
  try {
    const count = /^se\.nr_migrations\s*:\s*(\d+)/m.exec(read(`${proc}/sched`))?.[1]
    if (count !== undefined) migrations = Number(count)
  } catch (error) {
    if (!missing(error) && (error as NodeJS.ErrnoException).code !== 'EACCES') throw error
  }
  return { lastCpu: Number.isInteger(lastCpu) ? lastCpu : null, migrations: migrations ?? null }
}

export function recordProcess(out: string, role: keyof typeof sets796, pid: number, subject: string, permitExit = false) {
  try {
    const proc = `/proc/${pid}`
    const affinity = allowedCpus(read(`${proc}/status`))
    const cgroup = /^0::(\/[^\n]+)$/m.exec(read(`${proc}/cgroup`))?.[1]
    const placement = { ...stamp(), pid, subject, role, affinity, cgroup, ...cpuSnapshot(proc) }
    appendRecord(join(out, 'placement.jsonl'), placement)
    if (cpuList(affinity) !== cpuList(sets796[role])) {
      throw new WrongCpuMask(`${subject} ${pid} mask ${cpuList(affinity)}, expected ${cpuList(sets796[role])}`)
    }
    if (!cgroup?.startsWith(`/${measurementSlice}/`)) throw new Error(`${subject} ${pid} is outside ${measurementSlice}`)
    return cgroup
  } catch (error) {
    if (!permitExit || !missing(error)) throw error
    appendRecord(join(out, 'placement.jsonl'), { ...stamp(), pid, subject, role, exited: true })
  }
}

export function placedComposeOverride() {
  const pin = `    cgroup_parent: ${measurementSlice}\n    cpuset: "${cpuList(sets796.server)}"\n    labels: ["${workloadLabel}"]\n`
  return `services:
  app:
    image: ${parentImage}
${pin}  migrate:
    image: ${parentImage}
${pin}  db:
${pin}  caddy:
${pin}    ports: !override
      - "127.0.0.1::443"
`
}

export function recordComposePlacement(out: string, compose: (argv: string[]) => string) {
  for (const service of ['app', 'migrate', 'db', 'caddy']) {
    const id = compose(['ps', '-aq', service])
    if (!/^[0-9a-f]{12,64}$/.test(id)) throw new Error(`Expected one Compose container for ${service}`)
    const [pid, image, cpuset, parent] = JSON.parse(execFileSync('docker', [
      'inspect', '--format', '[{{.State.Pid}},{{json .Image}},{{json .HostConfig.CpusetCpus}},{{json .HostConfig.CgroupParent}}]', id,
    ], { encoding: 'utf8', timeout: 30_000 }))
    appendRecord(join(out, 'placement.jsonl'), { ...stamp(), service, id, pid, image, cpuset, parent })
    if (parent !== measurementSlice) throw new Error(`Wrong cgroup parent for ${service}`)
    if (!cpuset || cpuList(parseCpuList(cpuset)) !== cpuList(sets796.server)) {
      throw new WrongCpuMask(`Wrong configured CPU mask for ${service}: ${cpuset || 'unset'}`)
    }
    if ((service === 'app' || service === 'migrate') && image !== parentImageId) throw new Error(`P image mismatch for ${service}`)
    // The one-shot migration has already exited by the time Compose is ready.
    if (service === 'migrate' && pid === 0) continue
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error(`${service} has no running process`)
    const cgroup = recordProcess(out, 'server', pid, service)
    const effective = parseCpuList(read(`/sys/fs/cgroup${cgroup}/cpuset.cpus.effective`).trim())
    appendRecord(join(out, 'placement.jsonl'), { ...stamp(), service, cgroup, effective })
    if (cpuList(effective) !== cpuList(sets796.server)) throw new WrongCpuMask(`Wrong effective CPU mask for ${service}`)
  }
}
