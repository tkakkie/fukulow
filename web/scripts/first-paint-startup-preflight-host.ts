import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, openSync, closeSync, statfsSync } from 'node:fs'
import { loadavg } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { maxLoad15, workers } from '../../load/launcher/launcher.ts'
import { startupDocker } from '../../load/startup-1367-diag/docker-ownership.ts'
import type { Job } from '../../load/launcher/queue.ts'
import { linuxForeignWorkers } from './first-paint-startup-linux-processes.ts'
import type { StartupDocker } from './first-paint-startup-preflight-teardown.ts'

export function localStartupDocker(jobEnv: Job['env']) {
  const env = { ...process.env, ...jobEnv }
  const endpoint = (!env.DOCKER_CONTEXT && env.DOCKER_HOST ||
    startupDocker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], env)).trim()
  if (!endpoint.startsWith('unix:///')) throw new Error('Startup preflight requires a local Docker Unix socket')
  return { ...env, DOCKER_HOST: endpoint, DOCKER_CONTEXT: '' }
}

export async function startupPreflightHost(options: {
  root: string; job: Job; user: string; busy: string; docker: StartupDocker; stop: AbortSignal;
}) {
  const { root, job, user, busy, docker, stop } = options
  if (existsSync(busy)) throw new Error('HOST-BUSY held; refusing startup preflight')
  const bootLog = openSync(join(root, 'boot-796.log'), 'wx')
  try {
    execFileSync(process.execPath, ['load/harness-core/boot-796.ts', 'check', '--measurement-user', user], {
      cwd: job.worktree, stdio: ['ignore', bootLog, bootLog], timeout: 30_000, killSignal: 'SIGKILL',
    })
  } finally { closeSync(bootLog) }
  const dockerRoot = docker(['info', '--format', '{{.DockerRootDir}}']).trim()
  if (!isAbsolute(dockerRoot)) throw new Error('Docker data directory unavailable')
  const disk = (path: string) => {
    const { bsize, bavail } = statfsSync(path)
    return bsize * bavail / 1024 ** 3
  }
  const freeGiB = { output: disk(dirname(job.out)), docker: disk(dockerRoot) }
  const minimum = Math.max(30, job.minFreeGiB ?? 30)
  const log = join(root, 'host-checks.jsonl')
  const record = (event: object) => appendFileSync(log, JSON.stringify(event) + '\n')
  record({ freeGiB, minimum })
  if (Object.values(freeGiB).some(value => value < minimum)) throw new Error(`Need ${minimum} GiB free for output and Docker`)
  const begin = performance.now()
  const samples: { elapsedMs: number; load15: number }[] = []
  for (;;) {
    stop.throwIfAborted()
    const load15 = loadavg()[2]
    const ps = execFileSync('ps', ['-Ao', 'pid=,command='], { encoding: 'utf8', timeout: 15_000 })
    const busyClaim = existsSync(busy)
    const containers = docker(['ps', '-q']).trim().split(/\s+/).filter(Boolean).length
    const workersSeen = workers(ps, process.pid).length + linuxForeignWorkers(process.pid).length
    const elapsedMs = performance.now() - begin
    record({ busyClaim, containers, workersSeen, elapsedMs, load15 })
    if (busyClaim || containers || workersSeen || !(load15 < maxLoad15)) {
      throw new Error('Ubuntu host failed the three-minute quiet check')
    }
    samples.push({ elapsedMs, load15 })
    if (elapsedMs >= 180_000) return { freeGiB, samples }
    await sleep(15_000, undefined, { signal: stop })
  }
}
