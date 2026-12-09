import { spawn } from 'node:child_process'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { startupOwnership, writeTeardown } from '../startup-1367-diag/ownership.ts'
import { startupDocker } from '../startup-1367-diag/docker-ownership.ts'
import { startupCommand } from '../startup-1367-diag/startup-scope.ts'
import { startupProcesses } from '../startup-1367-diag/stop-processes.ts'
import { finishStartupTeardown, startupInterruption, teardownStartup } from '../startup-1367-diag/teardown.ts'

const [output, claim, ...command] = process.argv.slice(2)
const busy = process.env.FUKULOW_HOST_BUSY
const ownership = startupOwnership()
if (!output || !busy || !claim || !process.send || !command.length) throw new Error('Expected an owned startup matrix from load/launch.ts')
const ownsClaim = () => {
  try { return readFileSync(busy, 'utf8') === claim }
  catch { return false }
}

const { signal: stop, interrupt } = startupInterruption((event, listener) => process.on(event, listener), process.connected)
const stopped = new Promise<void>(resolve => stop.addEventListener('abort', () => resolve(), { once: true }))

const dockerEnv = { ...process.env }
const docker = (args: string[], timeout?: number) => startupDocker(args, dockerEnv, timeout)

let group: number | undefined
let matrixExited = false
let exit = 1
try {
  if (!ownsClaim()) throw new Error('HOST-BUSY claim changed before starting the matrix')
  if (!stop.aborted) {
    const endpoint = !dockerEnv.DOCKER_CONTEXT && dockerEnv.DOCKER_HOST ||
      docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']).trim()
    if (!endpoint.startsWith('unix:///')) throw new Error('Startup matrix requires a local Docker Unix socket')
    // Compose may use a separate CLI config to find its plugin. Both sides must query the same daemon.
    dockerEnv.DOCKER_HOST = endpoint
    delete dockerEnv.DOCKER_CONTEXT
    dockerEnv.FUKULOW_STARTUP_OUTPUT = output
    const [file, ...args] = startupCommand(command, ownership.owner)
    const matrix = spawn(file, args, { env: dockerEnv, stdio: 'inherit', detached: true })
    group = matrix.pid
    const done = new Promise<number>((resolve, reject) => {
      matrix.once('error', reject)
      matrix.once('exit', (code, signal) => {
        matrixExited = true
        if (signal) interrupt(`matrix received ${signal}`)
        resolve(code ?? 1)
      })
    })
    writeTeardown(ownership.directory, { owner: ownership.owner, confirmed: false, reason: `matrix group ${group ?? 'unknown'} started; teardown is pending` })
    const result = await Promise.race([done, stopped])
    if (typeof result === 'number') exit = result
  }
} catch (error) {
  interrupt(String(error))
}

const problems = group === undefined ? [] : await teardownStartup(ownership.owner, {
  processes: startupProcesses(ownership, group, () => matrixExited), docker, pause: sleep,
})
const confirmed = problems.length === 0
const interruption = (stop.reason as string | undefined) ?? (exit !== 0 ? `matrix exited ${exit}` : undefined)
if (interruption || !confirmed) {
  const path = join(output, 'matrix.json')
  try {
    const current = JSON.parse(readFileSync(path, 'utf8'))
    const scratch = `${path}.${process.pid}.tmp`
    writeFileSync(scratch, JSON.stringify({ ...current, outcome: 'INVALID',
      failure: [current.failure, interruption, ...problems].filter(Boolean).join('; ') }, null, 2))
    renameSync(scratch, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`Could not mark matrix INVALID: ${String(error)}`)
  }
  exit = 1
}

const reason = [interruption, ...problems].filter(Boolean).join('; ') || 'workload teardown confirmed'
writeTeardown(ownership.directory, { owner: ownership.owner, confirmed, reason })
console.log(confirmed ? reason : `HOST-BUSY kept: ${reason}`)
finishStartupTeardown({
  confirmed, disconnected: !process.connected, ownsClaim,
  release: () => { rmSync(busy); console.log('HOST-BUSY released after launcher exit') },
})
process.exit(exit)
