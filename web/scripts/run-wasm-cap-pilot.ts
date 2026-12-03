// #1308 diagnostic P/P only. Run --plan for the frozen schedule.
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pinned } from '../../load/harness-core/cpusets.ts'
import { measurementSlice, sets796 } from '../../load/harness-core/frequency-layout.ts'
import { stamp, writeRecord } from './wasm-cap-pilot/artifacts.ts'
import { runPilotBlocks, type Worker } from './wasm-cap-pilot/blocks.ts'
import { writeCoverage } from './wasm-cap-pilot/coverage.ts'
import { assertHousekeeping, externalPath, parsePins, requireLauncher, verifyBrowserPackage, verifyImage, verifyReceiveArtifacts, type Pins } from './wasm-cap-pilot/pins.ts'
import { browserVersion, parentImage, parentImageId, parentSha, pilotPlan } from './wasm-cap-pilot/plan.ts'
import { createObserver } from './wasm-cap-pilot/validity.ts'
import type { Job } from './wasm-cap-pilot/worker.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))

export function parsePilotArgs(args: string[]): { mode: '--plan' } | {
  mode: '--pilot' | '--pilot-rehearsal'; config: string; output: string
} {
  const [mode, config, output] = args
  if (mode === '--plan' && args.length === 1) return { mode }
  if ((mode === '--pilot' || mode === '--pilot-rehearsal') && args.length === 3 && config && output) {
    return { mode, config, output }
  }
  throw new Error('Usage: --plan | --pilot[-rehearsal] <pins.json> <fresh-output>')
}

function worker(pins: Pins): Worker {
  let sequence = 0
  return async (out, unit) => {
    const file = join(out, 'job.json')
    writeRecord(file, { out, unit, pins } satisfies Job)
    const receiveFlags = unit.kind === 'receive' ? ['--expose-gc'] : []
    if (unit.kind === 'receive' && unit.trace) {
      receiveFlags.push('--trace-opt', '--trace-deopt', '--trace-wasm-compilation-times',
        '--trace-events-enabled', '--trace-event-categories=v8,v8.wasm,disabled-by-default-v8.compile',
        `--trace-event-file-pattern=${join(out, 'v8-trace.json')}`)
    }
    const command = pinned(sets796.client, [process.execPath, ...receiveFlags, 'web/scripts/wasm-cap-pilot/worker.ts', file])
    const fd = openSync(join(out, 'worker.log'), 'wx')
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn('systemd-run', [
          '--scope', '--quiet', '--collect', '--no-ask-password', `--slice=${measurementSlice}`,
          `--unit=fukulow1308-client-${process.pid}-${++sequence}.scope`, '--', ...command,
        ], { cwd: root, stdio: ['ignore', fd, fd] })
        child.once('error', reject)
        child.once('close', (code, signal) => resolve({ code, signal }))
      })
    } finally {
      closeSync(fd)
    }
  }
}

async function main() {
  const args = parsePilotArgs(process.argv.slice(2))
  if (args.mode === '--plan') {
    console.log(JSON.stringify(pilotPlan(), null, 2))
    return
  }
  requireLauncher(root)
  assertHousekeeping()
  const out = externalPath(root, args.output, true)
  const pins = parsePins(JSON.parse(readFileSync(externalPath(root, args.config), 'utf8')))
  pins.parentSource = externalPath(root, pins.parentSource)
  verifyBrowserPackage()
  verifyImage()
  verifyReceiveArtifacts(root, pins)

  const plan = pilotPlan(args.mode === '--pilot-rehearsal')
  mkdirSync(out, { mode: 0o700 })
  writeFileSync(join(out, 'competing-jobs.jsonl'), '', { flag: 'wx' })
  writeRecord(join(out, 'manifest.json'), {
    mode: args.mode, diagnostic: true, launchSession: process.env.FUKULOW_LAUNCH_SESSION,
    launchJob: process.env.FUKULOW_LAUNCH_JOB, plan, sets796, pins, parentSha, parentImage, parentImageId,
    node: process.version, browserVersion, started: stamp(),
  })
  try {
    const retained = await runPilotBlocks(out, plan, createObserver(out), worker(pins))
    writeCoverage(out, retained)
    writeRecord(join(out, 'status.json'), { diagnostic: true, outcome: 'complete', retained, ended: stamp() })
  } catch (error) {
    writeRecord(join(out, 'status.json'), { diagnostic: true, outcome: 'stopped', error: String(error), ended: stamp() })
    throw error
  }
}
if (import.meta.main) await main()
