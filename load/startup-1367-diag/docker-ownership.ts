import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process'
import { ownerFilter } from './ownership.ts'

type Docker = (args: string[]) => string
export const startupDockerTimeoutMs = 15_000
export function startupDocker(args: string[], env: NodeJS.ProcessEnv, timeout = startupDockerTimeoutMs,
  exec: (file: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string = execFileSync) {
  try {
    return exec('docker', args, { env, encoding: 'utf8', timeout, killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'] })
  } catch { throw new Error(`docker ${args[0]} ${args[1] ?? ''} failed`.trim()) }
}

const selectors = [
  { list: ['ps', '-aq', '--no-trunc'], remove: ['rm', '-f', '-v'], type: 'container' },
  { list: ['network', 'ls', '-q', '--no-trunc'], remove: ['network', 'rm'], type: 'network' },
  { list: ['volume', 'ls', '-q'], remove: ['volume', 'rm'], type: 'volume' },
]

export function startupProjectIsUnused(docker: Docker, project: string) {
  return selectors.every(({ list }) => !docker([...list, '--filter', `label=com.docker.compose.project=${project}`]).trim())
}

export function removeOwnedStartupResources(docker: Docker, owner: string, project?: string) {
  const filters = ['--filter', `label=${ownerFilter(owner)}`]
  if (project) filters.push('--filter', `label=com.docker.compose.project=${project}`)
  const identifiers = (list: string[]) => docker([...list, ...filters]).trim().split('\n').filter(Boolean)
  const problems: string[] = []
  for (const { list, remove, type } of selectors) {
    try {
      const ids = identifiers(list)
      if (ids.length) docker([...remove, ...ids])
    } catch (error) {
      problems.push(`${type} removal failed: ${String(error)}`)
    }
  }
  for (const { list, type } of selectors) {
    try {
      const ids = identifiers(list)
      if (ids.length) problems.push(`owned ${type} resources remain: ${ids.join(', ')}`)
    } catch (error) {
      problems.push(`owned ${type} listing failed: ${String(error)}`)
    }
  }
  return problems
}
