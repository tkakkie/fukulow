import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SCORED_NAVIGATIONS, STARTUP_WARMUPS, type StartupAttempt } from './first-paint-startup-cells.ts'
import { checkStartupF0Interleave, interleaveStartupF0 } from './first-paint-startup-interleave.ts'
import { faultTarget, pairedStartupCell, startupCellId, startupCellKey, type StartupArm, type StartupCell } from './first-paint-startup-plan.ts'
import { checkStagedStartupReport } from './first-paint-startup-report.ts'
import { startupWorker } from './first-paint-startup-worker.ts'

export const STARTUP_PROJECT = 'fukulow-fp1367'
const harness = fileURLToPath(new URL('./first-paint.ts', import.meta.url))
const cwd = fileURLToPath(new URL('../..', import.meta.url))

export type StartupImage = { image: string; sha: string }

export function startupCellRunner(options: {
  attemptRoot: string
  mode: '--rehearsal' | '--formal'
  pins: Record<StartupArm, StartupImage>
  images: Partial<Record<StartupArm, string>>
  inspectImage: (pin: StartupImage) => string
  hostFailures: () => string[]
}) {
  function verifyImage(arm: StartupArm) {
    if (options.inspectImage(options.pins[arm]) !== options.images[arm]) throw new Error(`Image changed for arm ${arm}`)
  }

  function launch(cell: StartupCell, round: number, paired = false) {
    const out = join(options.attemptRoot, `r${round}-${startupCellId(cell)}`)
    mkdirSync(out)
    verifyImage(cell.arm)
    const log = openSync(join(out, 'run.log'), 'wx')
    let child: ChildProcess
    try {
      child = spawn(process.execPath, [harness], { cwd, stdio: ['ignore', log, log, ...(paired ? ['ipc' as const] : [])], env: {
        ...process.env, FIRST_PAINT_EXTERNAL: '0', FIRST_PAINT_DOMAIN: 'localhost',
        FIRST_PAINT_PROJECT: paired ? `${STARTUP_PROJECT}-${cell.arm === 'A' ? 'a' : 'staged'}` : STARTUP_PROJECT,
        FIRST_PAINT_OUT: out, FIRST_PAINT_IMAGE: options.images[cell.arm], FIRST_PAINT_SOURCE_SHA: '',
        FIRST_PAINT_IMAGE_DIGEST: options.images[cell.arm], FIRST_PAINT_STARTUP_WORKER: paired ? '1' : '0',
        FIRST_PAINT_RTT_MS: '', FIRST_PAINT_WARMUP: String(STARTUP_WARMUPS), FIRST_PAINT_RUNS: String(SCORED_NAVIGATIONS),
        FIRST_PAINT_SCENARIO: cell.path, FIRST_PAINT_STARTUP_ARM: cell.arm, FIRST_PAINT_STARTUP_MODE: options.mode,
        FIRST_PAINT_STARTUP_PROFILE: cell.profile, FIRST_PAINT_STARTUP_FAULT: cell.fault, FIRST_PAINT_STARTUP_TARGET: faultTarget(cell),
      } })
    } finally {
      closeSync(log)
    }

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

  async function monitored<T>(failures: string[], run: () => Promise<T>) {
    let inCellLoad1Max = loadavg()[0]
    const poll = setInterval(() => {
      inCellLoad1Max = Math.max(inCellLoad1Max, loadavg()[0])
      for (const failure of options.hostFailures()) if (!failures.includes(failure)) failures.push(failure)
    }, 5_000)
    try {
      const result = await run()
      return { ...result, inCellLoad1Max }
    } finally {
      clearInterval(poll)
    }
  }

  return {
    runCell(cell: StartupCell, round: number, failures: string[]) {
      return monitored(failures, async () => {
        const run = launch(cell, round)
        const code = await new Promise<number | null>((resolve, reject) => {
          run.child.once('error', reject)
          run.child.once('exit', resolve)
        })
        verifyImage(cell.arm)
        return code === 0 ? run.readReport(false) : { runs: [], failure: `Round ${round}: cell harness exited ${code}; see run.log` }
      })
    },
    runPair(cell: StartupCell, round: number, failures: string[]) {
      return monitored(failures, async () => {
        const a = launch(pairedStartupCell(cell), round, true)
        const combined = startupWorker(a.child)
        let staged: ReturnType<typeof startupWorker> | undefined
        let readStaged: typeof a.readReport | undefined
        let failure: string | undefined
        const first = round % 2 === 1 ? 'A' : 'A′'
        try {
          await combined.ready
          const ap = launch(cell, round, true)
          staged = startupWorker(ap.child)
          await staged.ready
          const workers = { A: combined, 'A′': staged }
          const capture = await interleaveStartupF0(first, (arm, run) => workers[arm].navigate(run))
          await combined.save(capture.attempts.A)
          await staged.save(capture.attempts['A′'])
          if (capture.complete) readStaged = ap.readReport
          else failure = 'Interleaved F0 pair exhausted the navigation replacement budget'
        } catch (error) {
          failure = `Interleaved F0 capture failed: ${String(error)}`
        } finally {
          const statuses = await Promise.allSettled([combined.close(), staged?.close()])
          if (statuses.some((status) => status.status === 'rejected' || (status.value !== 0 && status.value !== undefined))) {
            failure ??= 'Interleaved F0 worker failed to exit cleanly; see run.log'
          }
        }
        if (!readStaged || failure) return { runs: [], paired: { runs: [] }, failure }
        const completed = readStaged(true)
        const paired = a.readReport(true)
        if (!checkStartupF0Interleave(paired.runs, completed.runs, first)) throw new Error('F0 report order disagrees with interleaved capture')
        return { ...completed, paired }
      })
    },
  }
}
