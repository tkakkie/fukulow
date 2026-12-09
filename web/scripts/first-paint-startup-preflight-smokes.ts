import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startupCleanupEvidence, startupLauncherTeardown, startupOwnedResources, startupJson,
  readStartupTeardown, recoverStartupSmokeClaim, releaseStartupSmokeClaim, signalStartupSupervisor,
  startupKillSurvivors, startupSignalTargets, type StartupDocker,
} from './first-paint-startup-preflight-teardown.ts'
import { checkStartupGuardSmoke, startupSmokeCapturePath, startupSmokeEvidence } from './first-paint-startup-preflight-evidence.ts'
import { launchStartupPreflightJob, smokeStartupQueue } from './first-paint-startup-preflight-launch.ts'
import { parseHostBusy } from '../../load/launcher/host-busy.ts'
import type { Queue } from '../../load/launcher/queue.ts'

const cases = ['normal', 'guard', 'term', 'kill'] as const
type SmokeCase = typeof cases[number]
type Options = { queue: Queue; root: string; config: object; env: NodeJS.ProcessEnv; docker: StartupDocker; stop: AbortSignal;
  record: (name: string, evidence: object) => void }

async function runSmoke(options: Options, check: SmokeCase) {
  const { queue, config, env, docker, stop, record } = options
  const directory = join(options.root, check)
  mkdirSync(directory)
  const configPath = join(directory, 'config.json')
  const queuePath = join(directory, 'queue.json')
  const smoke = smokeStartupQueue(queue, directory, configPath, check === 'term' || check === 'kill' ? 'hold' : check)
  const job = smoke.jobs[0]
  const teardownDir = join(directory, `${job.name}-teardown`)
  writeFileSync(configPath, JSON.stringify({ ...config, out: job.out }))
  writeFileSync(queuePath, JSON.stringify(smoke), { mode: 0o600 })
  const log = join(directory, 'launcher.log')
  const deadline = AbortSignal.any([stop, AbortSignal.timeout(15 * 60_000)])
  const launch = launchStartupPreflightJob(queuePath, log, job, env, deadline)
  try {
    let targets: ReturnType<typeof startupSignalTargets> | undefined
    let claim: string | undefined
    if (check === 'term' || check === 'kill') {
      await launch.waitFor(startupSmokeCapturePath(job.out))
      const pending = readStartupTeardown(teardownDir)
      const live = startupSmokeEvidence(job.out, pending.owner, false)
      if (!launch.pid) throw new Error('Smoke launcher PID unavailable')
      targets = startupSignalTargets(launch.pid, pending, live.scope.pid, live.capture.worker)
      const resources = startupOwnedResources(pending.owner, docker)
      if (Object.values(resources).some(ids => !ids.length)) throw new Error('Signal smoke requires live owned Docker resources')
      claim = readFileSync(queue.hostBusy, 'utf8')
      const held = parseHostBusy(claim)
      if (held?.session !== pending.owner || held.jobs.length !== 1 || held.jobs[0] !== job.name) {
        throw new Error('The ready smoke does not hold its launcher claim')
      }
      record(check, { outcome: 'SIGNALLING', launcher: launch.pid, supervisor: targets.supervisor.pid, pending, resources, ...live })
      if (check === 'kill') signalStartupSupervisor(targets.supervisor)
      else if (!launch.terminate()) throw new Error('Could not send SIGTERM to the smoke launcher')
    }
    const code = await launch.done
    deadline.throwIfAborted()
    const status = readStartupTeardown(teardownDir)
    record(check, { status, exit: code })
    const launcher = startupLauncherTeardown(directory, job.name, status, check !== 'kill', queue.hostBusy)
    if (code !== (check === 'normal' ? 0 : 3)) throw new Error(`Unexpected ${check} smoke launcher exit ${code}`)
    record(check, { outcome: 'VERIFYING', launcher })
    if (check === 'kill') {
      if (!targets || !claim || status.reason !== `matrix group ${targets.matrixProcess.group} started; teardown is pending`) {
        throw new Error('SIGKILL did not preserve pending teardown')
      }
      const survivors = startupKillSurvivors(status.owner, targets.matrixProcess)
      if (survivors.matrixPid === null && !survivors.scopePids.length) {
        throw new Error('No live matrix or scoped processes after supervisor SIGKILL')
      }
      if (readFileSync(queue.hostBusy, 'utf8') !== claim) throw new Error('SIGKILL did not retain the exact smoke claim')
      record(check, { survivors })
      const refusalLog = join(directory, 'refusal.log')
      const refusal = launchStartupPreflightJob(queuePath, refusalLog, job, env, deadline)
      const refused = (await refusal.done) !== 0 && /HOST-BUSY held; refusing the startup matrix/.test(readFileSync(refusalLog, 'utf8'))
      if (!refused) throw new Error('The retained smoke claim did not refuse a second matrix start')
      record(check, { refusal: 'HOST-BUSY held; refusing the startup matrix' })
      const recovery = await recoverStartupSmokeClaim({ busy: queue.hostBusy, claim,
        ownership: { owner: status.owner, directory: teardownDir }, targets, docker })
      record(check, { recovery })
      deadline.throwIfAborted()
      releaseStartupSmokeClaim(queue.hostBusy, claim, status.owner, recovery.confirmed)
      record(check, { outcome: 'PASS', hostBusyAfterRecovery: 'released' })
      return
    }

    const cleanup = startupCleanupEvidence(status.owner, docker)
    record(check, { cleanup })
    if (!cleanup.empty) throw new Error(`Owned ${check} smoke process or Docker resources survived teardown`)
    if (check === 'guard') record(check, checkStartupGuardSmoke(job.out, status.owner))
    else if (check === 'normal') {
      const matrix = startupJson(join(job.out, 'matrix.json'))
      if (matrix.outcome !== 'COMPLETE' || matrix.owner !== status.owner) throw new Error('Normal smoke matrix did not complete')
      record(check, startupSmokeEvidence(job.out, status.owner, true))
    } else {
      const matrix = startupJson(join(job.out, 'matrix.json'))
      if (matrix.owner !== status.owner || matrix.outcome !== 'INVALID' || !matrix.failure?.includes('SIGTERM')) {
        throw new Error('Launcher SIGTERM did not invalidate the disposable matrix')
      }
    }
    record(check, { outcome: 'PASS' })
  } catch (error) {
    launch.terminate()
    await launch.done.catch(() => {})
    record(check, { outcome: 'INVALID', failure: String(error) })
    throw new Error(`${check} smoke: ${String(error)}; see ${directory}`)
  }
}

export async function runStartupPreflightSmokes(options: Options) {
  for (const check of cases) await runSmoke(options, check)
}
