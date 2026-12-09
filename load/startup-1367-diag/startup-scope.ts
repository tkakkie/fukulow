import { cpuList } from '../harness-core/cpusets.ts'
import { measurementSlice, sets796 } from '../harness-core/frequency-layout.ts'

const startupScope = (owner: string) => `fukulow668-fp1367-${owner}.scope`
export const startupCgroup = (owner: string) => `/${measurementSlice}/${startupScope(owner)}`

export function startupCommand(argv: string[], owner: string, platform = process.platform) {
  if (platform !== 'linux') return argv
  const cpus = cpuList(sets796.client)
  // The scope constrains even helpers that exit before an affinity check can see them.
  return ['systemd-run', '--scope', '--quiet', '--collect', '--no-ask-password',
    `--slice=${measurementSlice}`, `--unit=${startupScope(owner)}`, `--property=AllowedCPUs=${cpus}`,
    '--', 'taskset', '-c', cpus, ...argv]
}
