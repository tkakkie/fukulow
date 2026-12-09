// Run after the diagnostic go, using its reviewed single-job rehearsal queue.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseQueue } from '../../load/launcher/queue.ts'
import { startupDocker } from '../../load/startup-1367-diag/docker-ownership.ts'
import { startupStopSignals } from '../../load/startup-1367-diag/teardown.ts'
import { startupMatrixConfig } from './first-paint-startup-matrix.ts'
import { localStartupDocker, startupPreflightHost } from './first-paint-startup-preflight-host.ts'
import { launchStartupPreflightJob } from './first-paint-startup-preflight-launch.ts'
import { runStartupPreflightSmokes } from './first-paint-startup-preflight-smokes.ts'
import { readStartupTeardown, startupCleanupEvidence, startupJson, startupLauncherTeardown } from './first-paint-startup-preflight-teardown.ts'

function writeRecord(path: string, data: object) {
  const scratch = `${path}.${process.pid}.tmp`
  writeFileSync(scratch, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
  renameSync(scratch, path)
}

export function invalidateStartupOutput(out: string, failure: string, preflight: string) {
  if (!lstatSync(out, { throwIfNoEntry: false })) mkdirSync(out)
  if (!lstatSync(out).isDirectory()) throw new Error('Cannot record INVALID outside the startup output directory')
  const path = join(out, 'matrix.json')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (file && !file.isFile()) throw new Error('Cannot replace a non-file matrix manifest')
  const manifest = file ? startupJson(path) : { mode: '--rehearsal', sampling: false }
  writeRecord(path, { ...manifest, outcome: 'INVALID',
    failure: [manifest.failure, failure].filter(Boolean).join('; '), preflight })
}

export async function runStartupPreflight(queuePath: string, user: string, preflightOnly: boolean) {
  const queue = parseQueue(readFileSync(queuePath, 'utf8'))
  const [job] = queue.jobs
  if (queue.jobs.length !== 1 || job.issue !== 1367 || lstatSync(job.out, { throwIfNoEntry: false })) {
    throw new Error('Startup preflight requires a single #1367 job with fresh output')
  }
  const root = join(queue.chainDir, 'startup-preflight')
  mkdirSync(root, { mode: 0o700 })
  const receipt = join(root, 'preflight.json')
  const checks: Record<string, object> = {}
  const record = (name: string, evidence: object) => {
    checks[name] = { ...checks[name], ...evidence }
    save('RUNNING')
  }
  function save(outcome: 'RUNNING' | 'PASS' | 'INVALID', failure?: string) {
    writeRecord(receipt, { outcome, failure, preflightOnly, queue: resolve(queuePath), checks })
  }
  const signals = new AbortController()
  const handlers = startupStopSignals.map(signal => {
    const abort = () => signals.abort(new Error(`Startup preflight interrupted by ${signal}`))
    process.on(signal, abort)
    return [signal, abort] as const
  })
  let scoring = false
  try {
    save('RUNNING')
    const [node, entry, configArg, mode, extra] = job.command
    const checkout = fileURLToPath(new URL('../..', import.meta.url))
    if (process.platform !== 'linux' || realpathSync(job.worktree) !== realpathSync(checkout) ||
        node !== 'node' || entry !== 'web/scripts/first-paint-startup-matrix.ts' || !configArg || mode !== '--rehearsal' || extra) {
      throw new Error('Expected a plain Node #1367 Ubuntu rehearsal command from this worktree')
    }
    const config = startupMatrixConfig(readFileSync(resolve(job.worktree, configArg), 'utf8'))
    if (config.out !== job.out || resolve(job.out) !== job.out || config.hostGuard !== 'linux' ||
        !Object.values(config.images).every(pin => /^sha256:[a-f0-9]{64}$/.test(pin.image))) {
      throw new Error('Ubuntu preflight requires the supervised output path and four pinned image IDs')
    }
    const env = localStartupDocker(job.env)
    const docker = (args: string[], timeout?: number) => startupDocker(args, env, timeout)
    const stop = signals.signal
    const approved = { ...queue, jobs: [{ ...job, env: { ...job.env, DOCKER_HOST: env.DOCKER_HOST, DOCKER_CONTEXT: '' } }] }
    record('host', await startupPreflightHost({ root, job, user, busy: queue.hostBusy, docker, stop }))
    await runStartupPreflightSmokes({ queue: approved, root, config, env, docker, stop, record })
    stop.throwIfAborted()
    save('PASS')
    console.log(`Ubuntu startup preflight passed. Receipt ${receipt}`)
    if (preflightOnly) return

    scoring = true
    const scoredQueue = join(root, 'scored-queue.json')
    const scoredConfig = join(root, 'scored-config.json')
    writeFileSync(scoredConfig, JSON.stringify(config), { mode: 0o600 })
    writeFileSync(scoredQueue, JSON.stringify({ ...approved,
      jobs: [{ ...approved.jobs[0], command: [node, entry, scoredConfig, mode] }],
    }), { mode: 0o600 })
    const launch = launchStartupPreflightJob(scoredQueue, join(root, 'scored-launcher.log'), job, env, stop)
    console.log(`Started the reviewed startup rehearsal. Logs in ${queue.chainDir}`)
    const exit = await launch.done
    stop.throwIfAborted()
    const status = readStartupTeardown(join(queue.chainDir, `${job.name}-teardown`))
    record('scoredTeardown', { status, exit })
    const launcher = startupLauncherTeardown(queue.chainDir, job.name, status, true, queue.hostBusy)
    const cleanup = startupCleanupEvidence(status.owner, docker)
    record('scoredTeardown', { launcher, cleanup, exit })
    if (exit !== 0 || !cleanup.empty || startupJson(join(job.out, 'matrix.json')).outcome !== 'COMPLETE') {
      throw new Error('Startup rehearsal or its teardown failed')
    }
    save('PASS')
  } catch (error) {
    const failure = String(error)
    save('INVALID', failure)
    if (scoring || !existsSync(job.out)) invalidateStartupOutput(job.out, failure, receipt)
    throw error
  } finally {
    for (const [signal, abort] of handlers) process.off(signal, abort)
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    queue: { type: 'string' }, 'measurement-user': { type: 'string' }, 'preflight-only': { type: 'boolean' },
  } })
  if (!values.queue || !values['measurement-user']?.trim()) {
    throw new Error('Usage: first-paint-startup-preflight.ts --queue FILE --measurement-user USER [--preflight-only]')
  }
  await runStartupPreflight(values.queue, values['measurement-user'], values['preflight-only'] ?? false)
}
