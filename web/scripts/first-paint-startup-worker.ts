import { writeFileSync } from 'node:fs'
import type { ChildProcess } from 'node:child_process'
import { faultLabel } from './first-paint-startup-plan.ts'
import { prepareStartupFaultCells, replaceStartupNavigations, type StartupAttempt } from './first-paint-startup-cells.ts'
import { attachStartupAppTimings } from './first-paint-startup-app-timing.ts'

import { runStartupSmokeCapture } from './first-paint-startup-smoke-capture.ts'
import { startupSmokeWorker } from './first-paint-startup-smoke-mode.ts'

type Command = { kind: 'navigate'; run: number } | { kind: 'report'; attempts: StartupAttempt[] } | { kind: 'stop' }
type Reply = { kind: 'ready' | 'saved' } | { kind: 'navigation'; attempt: StartupAttempt }

async function serveStartupWorker(
  navigate: (run: number) => Promise<StartupAttempt>, save: (attempts: StartupAttempt[]) => void,
) {
  if (!process.send || !process.connected) throw new Error('Interleaved startup worker requires matrix IPC')
  const reply = (message: Reply) => new Promise<void>((resolve, reject) => {
    process.send!(message, (error: Error | null) => error ? reject(error) : resolve())
  })
  let wake: (command: Command) => void
  const wait = () => new Promise<Command>((resolve) => { wake = resolve })
  const receive = (command: Command) => wake(command)
  const stop = () => receive({ kind: 'stop' })
  process.on('message', receive)
  process.once('disconnect', stop)
  process.once('SIGTERM', stop)
  try {
    let next = wait()
    await reply({ kind: 'ready' })
    while (process.connected) {
      const command = await next
      if (command.kind === 'stop') return
      next = wait()
      if (command.kind === 'navigate') {
        await reply({ kind: 'navigation', attempt: await navigate(command.run) })
      } else {
        save(command.attempts)
        await reply({ kind: 'saved' })
      }
    }
  } finally {
    process.off('message', receive)
    process.off('disconnect', stop)
    process.off('SIGTERM', stop)
    // Keep IPC available for the final browser guard and teardown.
  }
}

export function startupWorker(child: ChildProcess) {
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  let receive: (reply: Reply) => void
  let rejectReply: (reason: unknown) => void
  const ended = exited.then((code) => rejectReply(new Error(`Startup worker exited ${code}; see run.log`)), (error) => rejectReply(error))
  const disconnected = () => rejectReply(new Error('Startup worker disconnected before replying; see run.log'))
  child.on('message', (message: Reply | { kind: 'invalid' }) => { if (message.kind !== 'invalid') receive(message) })
  child.once('disconnect', disconnected)
  function waitForReply() {
    return new Promise<Reply>((resolve, reject) => { receive = resolve; rejectReply = reject })
  }
  async function request(command: Command) {
    const reply = waitForReply()
    child.send(command, (error) => { if (error) rejectReply(error) })
    return reply
  }
  const ready = waitForReply().then((reply) => {
    if (reply.kind !== 'ready') throw new Error('Expected startup worker readiness')
  })
  return {
    ready,
    async navigate(run: number) {
      const reply = await request({ kind: 'navigate', run })
      if (reply.kind !== 'navigation') throw new Error('Expected startup worker navigation')
      return reply.attempt
    },
    async save(attempts: StartupAttempt[]) {
      if ((await request({ kind: 'report', attempts })).kind !== 'saved') throw new Error('Expected startup worker report')
    },
    async close() {
      child.off('disconnect', disconnected)
      if (child.connected) child.send({ kind: 'stop' } satisfies Command, (error) => { if (error && child.connected) child.disconnect() })
      await ended
      return exited
    },
  }
}

export async function runStartupCapture(
  options: Parameters<typeof prepareStartupFaultCells>[0],
  resultsPath: string,
  reportEnvelope: object,
  readAppLogs?: () => string,
) {
  const { config } = options
  if (config.mode) {
    const label = faultLabel(config.faultMode, config.target === 'timeline')
    console.log(`Startup fault mode ${config.faultMode}${label ? ` (${label})` : ''}`)
  }
  const { cells, envelope } = await prepareStartupFaultCells(options)
  const smoke = startupSmokeWorker(process.env)
  if (smoke) return runStartupSmokeCapture(smoke, options.output, cells)
  function save(rawCells: Record<string, StartupAttempt[]>) {
    if (options.proxy.appLogIds?.size) {
      attachStartupAppTimings(Object.values(rawCells).flatMap((runs) =>
        runs.flatMap((run) => 'proxyRequests' in run ? run.proxyRequests : [])),
      options.proxy.appLogIds, readAppLogs ?? (() => ''))
      options.proxy.appLogIds.clear()
    }
    writeFileSync(resultsPath, JSON.stringify({ ...reportEnvelope, ...envelope(rawCells) }, null, 2))
    console.log(`Saved full measurement results to ${resultsPath}`)
  }
  if (process.env.FIRST_PAINT_STARTUP_WORKER === '1') {
    if (cells.length !== 1 || !options.config.mode) throw new Error('Expected one matrix worker cell')
    const [cell] = cells
    await serveStartupWorker(cell.navigate, (attempts) => save({ [cell.key]: attempts }))
    return
  }
  const rawCells: Record<string, StartupAttempt[]> = {}
  for (const cell of cells) {
    console.log(`Measuring startup fault for ${cell.key} (${options.runsPerCell} valid warm runs)...`)
    rawCells[cell.key] = await replaceStartupNavigations(options.runsPerCell, cell.navigate)
  }
  save(rawCells)
}
