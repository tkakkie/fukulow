import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { parseQueue } from '../launcher/queue.ts'
import { sets796, measurementSlice } from '../harness-core/frequency-layout.ts'
import { harnessSha } from './pins.ts'
import { root, workloadPrefix } from './stack.ts'

const [option, directory, hostBusy, date, quote, extra] = process.argv.slice(2)
if ((option !== '--rehearsal' && option !== '--formal') || !directory || !hostBusy ||
    !date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !quote?.trim() || extra) {
  throw new Error('Usage: queue.ts --rehearsal|--formal <kit directory> <HOST-BUSY> <go date> <quoted go>')
}
if (lstatSync(hostBusy, { throwIfNoEntry: false })) throw new Error('HOST-BUSY exists')
const kit = resolve(directory)
const mode = option === '--rehearsal' ? 'rehearsal' : 'formal'
const name = `fp1487-${mode}`
const chainDir = join(kit, `chain-${mode}`)
const out = join(kit, mode)
if (lstatSync(out, { throwIfNoEntry: false })) throw new Error('Run already attempted')
const cpus = sets796.client.join(',')
const workloadLabel = workloadPrefix + randomUUID()
const queue = parseQueue(JSON.stringify({
  name, chainDir, hostBusy: resolve(hostBusy),
  jobs: [{
    name, issue: 1487, go: { quote, date }, worktree: root, commit: harnessSha(), out,
    workloadLabel, minFreeGiB: 30,
    requireHost: { boost: '0', policyBoost: '0', platformProfile: 'performance' },
    gate: [process.execPath, 'load/harness-core/boot-796.ts', 'check', '--measurement-user', userInfo().username],
    command: ['systemd-run', '--scope', '--quiet', '--collect', '--no-ask-password', `--slice=${measurementSlice}`,
      `--unit=fukulow668-${name}-${process.pid}.scope`, `--property=AllowedCPUs=${cpus}`, '--', 'taskset', '-c', cpus,
      process.execPath, 'load/first-paint-1487/run.ts', option, out, join(kit, 'pins.json'),
      ...(mode === 'formal' ? [join(kit, 'rehearsal', 'gate.json')] : [])],
    env: { PLAYWRIGHT_BROWSERS_PATH: join(kit, 'browsers'), DBUS_SESSION_BUS_ADDRESS: 'disabled:', FUKULOW_1487_WORKLOAD: workloadLabel },
  }],
}))
mkdirSync(chainDir)
writeFileSync(join(kit, `queue-${mode}.json`), JSON.stringify(queue, null, 2) + '\n', { flag: 'wx' })
