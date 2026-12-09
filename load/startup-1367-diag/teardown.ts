import { removeOwnedStartupResources } from './docker-ownership.ts'

export const startupStopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
export function startupInterruption(on: (event: string, listener: (detail?: unknown) => void) => void, connected: boolean) {
  const stop = new AbortController()
  const interrupt = (reason: string) => stop.abort(reason)
  const disconnect = () => interrupt('launcher exited before the matrix finished')
  for (const signal of startupStopSignals) on(signal, () => interrupt(signal))
  on('disconnect', disconnect)
  on('uncaughtException', error => interrupt(String(error)))
  on('unhandledRejection', error => interrupt(String(error)))
  if (!connected) disconnect()
  return { signal: stop.signal, interrupt }
}

type TeardownDeps = {
  processes: (signal: NodeJS.Signals | 0) => string[]
  docker: (args: string[]) => string
  pause: (ms: number) => Promise<unknown>
}

export async function teardownStartup(owner: string, deps: TeardownDeps) {
  const { processes, docker, pause } = deps
  const inspect = (signal: NodeJS.Signals | 0) => {
    try { return processes(signal) }
    catch (error) { return [`process teardown unconfirmed: ${String(error)}`] }
  }
  let remaining = inspect('SIGTERM')
  for (let poll = 0; remaining.length && poll < 6; poll++) {
    await pause(500)
    remaining = inspect(0)
  }
  if (remaining.length) inspect('SIGKILL')
  // Recheck after Docker requests already accepted by the daemon can finish creating resources.
  const deadline = performance.now() + 35_000
  let resources: string[] = []
  for (let poll = 0; poll <= 15; poll++) {
    if (poll) await pause(1_000)
    inspect('SIGKILL')
    resources = removeOwnedStartupResources(docker, owner)
    if (performance.now() > deadline) {
      resources.push('Docker teardown did not settle within its deadline')
      break
    }
  }
  return [...inspect(0), ...resources]
}

export function finishStartupTeardown(options: {
  confirmed: boolean; disconnected: boolean; ownsClaim: () => boolean; release: () => void
}) {
  if (options.confirmed && options.disconnected && options.ownsClaim()) options.release()
}
