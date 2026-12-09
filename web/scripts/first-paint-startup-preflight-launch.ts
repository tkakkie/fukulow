import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Job, Queue } from '../../load/launcher/queue.ts'

export function launchStartupPreflightJob(queuePath: string, log: string, job: Job, env: NodeJS.ProcessEnv, stop: AbortSignal) {
  stop.throwIfAborted()
  const fd = openSync(log, 'wx', 0o600)
  const child = (() => {
    try {
      return spawn(process.execPath, [join(job.worktree, 'load/launch.ts'), '--queue', queuePath],
        { cwd: job.worktree, env, detached: true, stdio: ['ignore', fd, fd] })
    } finally { closeSync(fd) }
  })()
  const terminate = () => child.kill('SIGTERM')
  stop.addEventListener('abort', terminate, { once: true })
  let exited = false
  const done = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  }).finally(() => {
    exited = true
    stop.removeEventListener('abort', terminate)
  })
  void done.catch(() => {})
  return {
    pid: child.pid,
    done,
    terminate,
    async waitFor(path: string) {
      while (!existsSync(path)) {
        stop.throwIfAborted()
        if (exited) throw new Error(`Launcher exited before writing ${path}; see ${log}`)
        await sleep(250, undefined, { signal: stop })
      }
      if (exited) throw new Error(`Launcher exited before the signal check; see ${log}`)
    },
  }
}

export function smokeStartupQueue(queue: Queue, directory: string, config: string, variant: 'normal' | 'guard' | 'hold'): Queue {
  const job = queue.jobs[0]
  return { ...queue, chainDir: directory, jobs: [{ ...job, out: join(directory, 'out'),
    command: ['node', 'web/scripts/first-paint-startup-matrix.ts', config, '--preflight-smoke', variant],
    gate: undefined, rehearsal: undefined,
  }] }
}
