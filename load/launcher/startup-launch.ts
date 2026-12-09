import { join } from 'node:path'
import type { Deps } from './launcher.ts'
import type { Queue } from './queue.ts'
import { teardownPath, type Teardown } from '../startup-1367-diag/ownership.ts'

export type StartupSupervision = { directory: string; output: string; claim: string }

const stale = () => new Error('HOST-BUSY held; refusing the startup matrix. Check the previous launcher teardown status')

export function superviseStartupQueue(
  queue: Queue, deps: Deps,
  spawn: (argv: string[], options: Parameters<Deps['spawn']>[1], supervision: StartupSupervision) => ReturnType<Deps['spawn']>,
) {
  const job = queue.jobs.find(job => job.command.some(arg => /(^|\/)web\/scripts\/first-paint-startup-matrix\.ts$/.test(arg)))
  if (!job) return { queue, deps }
  if (queue.jobs.length !== 1) throw new Error('The startup matrix requires a single-job queue')
  if (deps.exists(queue.hostBusy)) throw stale()

  const directory = join(queue.chainDir, `${job.name}-teardown`)
  const jobLog = join(queue.chainDir, `${job.name}.log`)
  let claimed: string | undefined
  let owner: string | undefined
  const guarded: Deps = {
    ...deps,
    exists(path) {
      const found = deps.exists(path)
      // Also refuse a claim acquired by another launcher during the idle wait.
      if (found && path === queue.hostBusy) throw stale()
      return found
    },
    claim(path, content) {
      if (!deps.claim(path, content)) throw stale()
      claimed = content
      return true
    },
    spawn(argv, options) {
      if (options.log !== jobLog) return deps.spawn(argv, options)
      if (!claimed || deps.read(queue.hostBusy) !== claimed || !options.env?.FUKULOW_LAUNCH_SESSION) {
        throw new Error('Missing startup supervisor claim')
      }
      owner = options.env.FUKULOW_LAUNCH_SESSION
      return spawn(argv, options, { directory, output: job.out, claim: claimed })
    },
    remove(path) {
      if (path === queue.hostBusy && owner) {
        const raw = deps.read(teardownPath(directory))
        let status: Teardown | null = null
        try { status = raw ? JSON.parse(raw) : null } catch { /* unreadable teardown status retains the claim */ }
        if (status?.owner !== owner || status.confirmed !== true) {
          throw new Error(`startup supervisor teardown unconfirmed: ${status?.reason ?? 'missing or unreadable status'}`)
        }
        if (deps.read(path) !== claimed) throw new Error('HOST-BUSY changed before release')
      }
      deps.remove(path)
    },
  }
  // This job's supervisor handles Docker cleanup with a per-run label. The legacy label is shared.
  return { queue: { ...queue, jobs: [{ ...job, workloadLabel: undefined }] }, deps: guarded }
}
