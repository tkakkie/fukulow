import { removeOwnedStartupResources, startupDockerTimeoutMs } from './docker-ownership.ts'

const processTermMs = 3_000
const processPollMs = 500
const dockerSettleMs = 35_000
// Allow for Docker endpoint discovery, termination, the settling window and its final sweep.
export const startupTermGraceMs = startupDockerTimeoutMs + processTermMs + dockerSettleMs + startupDockerTimeoutMs + 5_000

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
  docker: (args: string[], timeout: number) => string
  pause: (ms: number) => Promise<unknown>
  mono?: () => number
}

export async function teardownStartup(owner: string, deps: TeardownDeps) {
  const { processes, docker, pause, mono = () => performance.now() } = deps
  const inspect = (signal: NodeJS.Signals | 0) => {
    try { return processes(signal) }
    catch (error) { return [`process teardown unconfirmed: ${String(error)}`] }
  }
  const termDeadline = mono() + processTermMs
  let remaining = inspect('SIGTERM')
  while (remaining.length && mono() < termDeadline) {
    await pause(Math.min(processPollMs, termDeadline - mono()))
    remaining = inspect(0)
  }
  if (remaining.length) inspect('SIGKILL')
  // Recheck after Docker requests already accepted by the daemon can finish creating resources.
  const deadline = mono() + dockerSettleMs
  const sweep = (until: number) => removeOwnedStartupResources(args => {
    const left = Math.ceil(until - mono())
    if (left <= 0) throw new Error('Docker teardown deadline exceeded')
    return docker(args, Math.min(startupDockerTimeoutMs, left))
  }, owner)
  while (mono() < deadline) {
    inspect('SIGKILL')
    sweep(deadline)
    const left = deadline - mono()
    if (left > 0) await pause(Math.min(1_000, left))
  }
  inspect('SIGKILL')
  // Budget one final sweep for resources that appeared at the end of the settling window.
  const resources = sweep(deadline + startupDockerTimeoutMs)
  return [...inspect(0), ...resources]
}

export function finishStartupTeardown(options: {
  confirmed: boolean; disconnected: boolean; ownsClaim: () => boolean; release: () => void
}) {
  if (options.confirmed && options.disconnected && options.ownsClaim()) options.release()
}
