import { execFileSync } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { loadavg, platform } from 'node:os'
import { basename, isAbsolute } from 'node:path'
import type { Browser } from '@playwright/test'
import { allowedCpus } from '../../load/harness-core/cpusets.ts'
import { workers } from '../../load/launcher/launcher.ts'
import type { Affinity, HostBoundary, Placement, RunHost } from '../../load/first-paint-1343-host-record.ts'

type Commands = {
  external: boolean
  compose(args: string[]): string
  docker(args: string[]): string
}

function bestEffort<T>(read: () => T) {
  try { return read() } catch { return null }
}

function markerEvidence(env: NodeJS.ProcessEnv): HostBoundary['busy'] {
  const { FUKULOW_HOST_BUSY: path, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = env
  if (!path || !isAbsolute(path) || basename(path) !== 'HOST-BUSY' || !job || !session) return null
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (stat.isFile()) {
        return { path, job, session, present: true,
          marker: { text: readFileSync(fd, 'utf8'), identity: `${stat.dev}:${stat.ino}:${stat.ctimeNs}` } }
      }
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path, job, session, present: false, marker: null }
  }
  return { path, job, session, present: null, marker: null }
}

function foreignWorkers() {
  const processes = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], {
    encoding: 'utf8', timeout: 5_000,
  }).split('\n').flatMap(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line)
    return row ? [{ pid: Number(row[1]), parent: Number(row[2]), command: row[3] }] : []
  })
  const parents = new Map(processes.map(({ pid, parent }) => [pid, parent]))
  if (!parents.has(process.pid)) throw new Error('process list did not include the harness')
  const invocation = new Set<number>()
  for (let pid = process.pid; pid && !invocation.has(pid); pid = parents.get(pid) ?? 0) invocation.add(pid)
  const foreign = processes.filter(row => !invocation.has(row.pid)).map(row => `${row.pid} ${row.command}`)
  return workers(foreign.join('\n'), process.pid).map(worker => Number(worker.split(/\s+/, 1)[0]))
}

export function readPrefetchHostBoundary(commands: Commands): HostBoundary {
  return {
    at: new Date().toISOString(),
    busy: markerEvidence(process.env),
    idle: {
      load15: loadavg()[2],
      // The external runner owns its disposable Compose stack across this invocation.
      foreignContainers: bestEffort(() => {
        const owned = commands.external ? commands.compose(['ps', '--status', 'running', '-q']).split(/\s+/).filter(Boolean) : []
        const running = commands.docker(['ps', '--no-trunc', '-q']).split(/\s+/).filter(Boolean)
        return running.filter(container => !owned.some(id => container.startsWith(id)))
      }),
      workers: bestEffort(foreignWorkers),
    },
  }
}

function processAffinity(pid: number, name?: string): Affinity | null {
  if (!Number.isSafeInteger(pid) || pid <= 0 || platform() !== 'linux') return null
  return bestEffort(() => {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    if (name && /^Name:\s+(.+)$/m.exec(status)?.[1] !== name) throw new Error('unexpected process name')
    return { pid, cpus: allowedCpus(status) }
  })
}

function containerAffinity(commands: Commands, service: string, processName: string) {
  return bestEffort(() => {
    const container = commands.compose(['ps', '-q', service]).trim()
    const pid = Number(commands.docker(['inspect', '--format', '{{.State.Pid}}', container]))
    return processAffinity(pid, processName)
  })
}

export async function readPrefetchBrowser(browser: Browser): Promise<{ build: RunHost['browser']; pid: number }> {
  try {
    const session = await browser.newBrowserCDPSession()
    try {
      const version = await session.send('Browser.getVersion')
      const processes = await session.send('SystemInfo.getProcessInfo')
      return {
        build: { version: browser.version(), product: version.product, revision: version.revision },
        pid: processes.processInfo.find(row => row.type === 'browser')?.id ?? 0,
      }
    } finally {
      await session.detach()
    }
  } catch {
    return { build: null, pid: 0 }
  }
}

export function readPrefetchPlacement(commands: Commands, browserPid: number): Placement {
  return {
    browser: processAffinity(browserPid),
    app: containerAffinity(commands, 'app', 'fukulow-server'),
    postgres: containerAffinity(commands, 'db', 'postgres'),
  }
}
