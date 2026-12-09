import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCORED_NAVIGATIONS, STARTUP_WARMUPS, type StartupAttempt } from './first-paint-startup-cells.ts'
import { checkStartupInterleave, interleaveStartupGroup } from './first-paint-startup-interleave.ts'
import { faultTarget, startupCellId, startupCellKey, type StartupArm, type StartupCell } from './first-paint-startup-plan.ts'
import { checkStagedStartupReport } from './first-paint-startup-report.ts'
import type { StartupSmokeMode } from './first-paint-startup-smoke-mode.ts'
import { startupWorker } from './first-paint-startup-worker.ts'
import type { StartupOwnership } from '../../load/startup-1367-diag/ownership.ts'

const harness = fileURLToPath(new URL('./first-paint.ts', import.meta.url))
const cwd = fileURLToPath(new URL('../..', import.meta.url))

export type StartupImage = { image: string; sha: string }
export const startupProjects = (owner: string) => ({ B: `fp1367-b-${owner}`, A: `fp1367-a-${owner}`,
  'A′': `fp1367-staged-${owner}`, 'A″': `fp1367-next-${owner}` }) satisfies Record<StartupArm, string>

export function startupCellRunner(options: {
  attemptRoot: string
  mode: '--rehearsal' | '--formal'
  pins: Record<StartupArm, StartupImage>
  images: Partial<Record<StartupArm, string>>
  inspectImage: (pin: StartupImage) => string
  hostFailures: () => string[]
  ownership: StartupOwnership
}) {
  const projects = startupProjects(options.ownership.owner)
  function verifyImage(arm: StartupArm) {
    if (options.inspectImage(options.pins[arm]) !== options.images[arm]) throw new Error(`Image changed for arm ${arm}`)
  }

  function launch(cell: StartupCell, round: number, invalidate: (failure: string) => void, interleaved = false,
    smoke?: StartupSmokeMode) {
    const out = join(options.attemptRoot, smoke ? 'capture' : `r${round}-${startupCellId(cell)}`)
    mkdirSync(out)
    verifyImage(cell.arm)
    const log = openSync(join(out, 'run.log'), 'wx')
    let child: ChildProcess
    try {
      child = spawn(process.execPath, [harness], { cwd, stdio: ['ignore', log, log, 'ipc'], env: {
        ...process.env, FIRST_PAINT_EXTERNAL: '0', FIRST_PAINT_DOMAIN: 'localhost',
        FIRST_PAINT_PROJECT: projects[cell.arm],
        FIRST_PAINT_OUT: out, FIRST_PAINT_IMAGE: options.images[cell.arm], FIRST_PAINT_SOURCE_SHA: '',
        FIRST_PAINT_IMAGE_DIGEST: options.images[cell.arm], FIRST_PAINT_STARTUP_WORKER: interleaved ? '1' : '0',
        FIRST_PAINT_STARTUP_SMOKE: smoke ? `${options.ownership.owner}:${smoke}` : '',
        FIRST_PAINT_RTT_MS: '', FIRST_PAINT_WARMUP: String(smoke ? 0 : STARTUP_WARMUPS),
        FIRST_PAINT_RUNS: String(smoke ? 0 : SCORED_NAVIGATIONS),
        FIRST_PAINT_SCENARIO: cell.path, FIRST_PAINT_STARTUP_ARM: cell.arm, FIRST_PAINT_STARTUP_MODE: options.mode,
        FIRST_PAINT_STARTUP_FAULT_MODE: cell.faultMode, FIRST_PAINT_STARTUP_PROFILE: cell.profile,
        FIRST_PAINT_STARTUP_FAULT: cell.fault, FIRST_PAINT_STARTUP_TARGET: faultTarget(cell),
      } })
    } finally {
      closeSync(log)
    }
    child.on('message', (reply: { kind?: string; failure?: string }) => {
      if (reply?.kind === 'invalid') invalidate(`${startupCellId(cell)}: ${reply.failure ?? 'Chromium guard failed'}`)
    })

    function readReport(requireComplete: boolean) {
      verifyImage(cell.arm)
      const report = join(out, 'results.json')
      const result = JSON.parse(readFileSync(report, 'utf8'))
      const failures = checkStagedStartupReport(result, cell, options.mode, options.pins[cell.arm].sha,
        options.images[cell.arm], requireComplete)
      if (failures.length) throw new Error(`${startupCellId(cell)}: ${failures.join('; ')}`)
      return { runs: result.rawCells[startupCellKey(cell)] as StartupAttempt[], report }
    }
    return { child, readReport }
  }

  async function monitored<T>(failures: string[], run: (invalidate: (failure: string) => void) => Promise<T>) {
    let inCellLoad1Max = loadavg()[0]
    const poll = setInterval(() => {
      inCellLoad1Max = Math.max(inCellLoad1Max, loadavg()[0])
      for (const failure of options.hostFailures()) if (!failures.includes(failure)) failures.push(failure)
    }, 5_000)
    try {
      let invalidate: (failure: string) => void = () => {}
      const invalid = new Promise<never>((_, reject) => { invalidate = failure => reject(new Error(failure)) })
      const result = await Promise.race([invalid, run(invalidate)])
      return { ...result, inCellLoad1Max }
    } finally {
      clearInterval(poll)
    }
  }

  return {
    async runSmoke(cell: StartupCell, mode: StartupSmokeMode, invalidate: (failure: string) => void) {
      const run = launch(cell, 0, invalidate, false, mode)
      const status = await new Promise<number | null>((resolve, reject) => {
        run.child.once('error', reject)
        run.child.once('exit', resolve)
      })
      if (status !== 0) throw new Error(`Startup smoke worker exited ${status}; see capture/run.log`)
    },
    runCell(cell: StartupCell, round: number, failures: string[]) {
      return monitored(failures, async invalidate => {
        const run = launch(cell, round, invalidate)
        const code = await new Promise<number | null>((resolve, reject) => {
          run.child.once('error', reject)
          run.child.once('exit', resolve)
        })
        verifyImage(cell.arm)
        return code === 0 ? run.readReport(false) : { runs: [], failure: `Round ${round}: cell harness exited ${code}; see run.log` }
      })
    },
    runGroup(cells: StartupCell[], round: number, failures: string[]) {
      return monitored(failures, async invalidate => {
        const order = cells.map(({ arm }) => arm)
        const workers = new Map<StartupArm, ReturnType<typeof startupWorker> & { readReport: ReturnType<typeof launch>['readReport'] }>()
        let failure: string | undefined
        try {
          for (const cell of cells) {
            const { child, readReport } = launch(cell, round, invalidate, true)
            const worker = { ...startupWorker(child), readReport }
            workers.set(cell.arm, worker)
            await worker.ready
          }
          const capture = await interleaveStartupGroup(order, (arm, run) => workers.get(arm)!.navigate(run))
          for (const arm of order) await workers.get(arm)!.save(capture.attempts[arm]!)
          if (!capture.complete) failure = 'Interleaved group exhausted the navigation replacement budget'
        } catch (error) {
          failure = `Interleaved capture failed: ${String(error)}`
        } finally {
          const statuses = await Promise.allSettled([...workers.values()].map((worker) => worker.close()))
          if (statuses.some((status) => status.status === 'rejected' || status.value !== 0)) {
            failure ??= 'Interleaved worker failed to exit cleanly; see run.log'
          }
        }
        if (failure) return { members: Object.fromEntries(cells.map((cell) => [startupCellId(cell), { runs: [], failure }])) }
        const reports = cells.map((cell) => ({ cell, result: workers.get(cell.arm)!.readReport(true) }))
        if (!checkStartupInterleave(Object.fromEntries(reports.map(({ cell, result }) => [cell.arm, result.runs])), order)) {
          throw new Error('Report order disagrees with interleaved capture')
        }
        return { members: Object.fromEntries(reports.map(({ cell, result }) => [startupCellId(cell), result])) }
      })
    },
  }
}
