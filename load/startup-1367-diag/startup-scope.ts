import { cpuList } from '../harness-core/cpusets.ts'
import { measurementSlice, sets796 } from '../harness-core/frequency-layout.ts'

const startupScope = (owner: string) => `fukulow668-fp1367-${owner}.scope`
export const startupCgroup = (owner: string) => `/${measurementSlice}/${startupScope(owner)}`

export function startupCommand(argv: string[], owner: string, platform = process.platform) {
  if (platform !== 'linux') return argv
  const unit = argv.findIndex(arg => arg.startsWith('--unit='))
  if (argv[0] !== 'systemd-run' || !argv.includes('--scope') || unit < 0) {
    throw new Error('Linux startup matrix needs its own systemd scope')
  }
  // The scope constrains even helpers that exit before an affinity check can see them.
  return argv.flatMap((arg, index) => index === unit
    ? [`--unit=${startupScope(owner)}`, `--property=AllowedCPUs=${cpuList(sets796.client)}`]
    : [arg])
}
