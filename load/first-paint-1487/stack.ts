import { execFileSync } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { firstPaintOverride } from '../../web/scripts/first-paint-stack.ts'
import { STARTUP_SERVICES } from '../../web/scripts/first-paint-startup-plan.ts'
import { startupComposeImages, ubuntuStartupStack } from '../../web/scripts/first-paint-startup-placement.ts'

export const workloadPrefix = 'io.fukulow.first-paint=1487-'
export const validWorkload = (label: unknown): label is string =>
  typeof label === 'string' && label.startsWith(workloadPrefix) && /^[a-f0-9-]{36}$/.test(label.slice(workloadPrefix.length))
export const root = fileURLToPath(new URL('../..', import.meta.url))

export function docker(args: string[], input?: string, timeout = 30_000, env = process.env) {
  try {
    return execFileSync('docker', args, { cwd: root, env, input, timeout, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  } catch (error) {
    const result = error as { status?: number; code?: string; signal?: string }
    throw new Error(`Docker ${args.slice(0, 2).join(' ')} failed (${result.status ?? result.code ?? result.signal})`)
  }
}

function projectResources(project: string) {
  if (!/^fp1487-[a-f0-9-]+-(parent|fix)$/.test(project)) throw new Error('Invalid owned project')
  const label = ['--filter', `label=com.docker.compose.project=${project}`]
  return {
    containers: docker(['ps', '-aq', ...label]).split('\n').filter(Boolean),
    networks: docker(['network', 'ls', '-q', ...label]).split('\n').filter(Boolean),
    volumes: docker(['volume', 'ls', '-q', ...label]).split('\n').filter(Boolean),
  }
}

export const remainingResources = (project: string) => Object.values(projectResources(project)).flat()

export function removeOwnedProject(project: string) {
  const { containers, networks, volumes } = projectResources(project)
  if (containers.length) docker(['rm', '-fv', ...containers])
  if (networks.length) docker(['network', 'rm', ...networks])
  if (volumes.length) docker(['volume', 'rm', ...volumes])
  if (remainingResources(project).length) throw new Error(`Compose resources still exist for ${project}`)
}

export function createStack(project: string, image: string, output: string, label?: string) {
  if (!/^fp1487-[a-f0-9-]+-(parent|fix)$/.test(project) || remainingResources(project).length) throw new Error('Compose project is already in use')
  const token = randomUUID()
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(COMPOSE_|FUKULOW_|POSTGRES_)/.test(key)))
  Object.assign(env, {
    COMPOSE_DISABLE_ENV_FILE: 'true', FUKULOW_VERSION: '0.0.0-dev', FUKULOW_DOMAIN: 'localhost',
    FUKULOW_EDGE_PREFIX: `10.${randomInt(128, 256)}.${randomInt(256)}`,
    POSTGRES_PASSWORD: randomUUID(), POSTGRES_APP_PASSWORD: randomUUID(), FUKULOW_SETUP_TOKEN: token,
  })
  const override = join(output, 'compose.override.yml')
  const dc = (args: string[], input?: string, timeout?: number) => docker([
    'compose', '--env-file', '/dev/null', '-p', project, '-f', 'compose.yml', '-f', override, '--profile', 'caddy', ...args,
  ], input, timeout, env)
  const linux = process.platform === 'linux' ? ubuntuStartupStack(output, args => dc(args, undefined, 120_000), docker) : undefined
  writeFileSync(override, firstPaintOverride(STARTUP_SERVICES, image, label, linux?.override), { flag: 'wx' })
  const check = () => Object.fromEntries(STARTUP_SERVICES.map(service => {
    const id = dc(['ps', '--all', '-q', service])
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error(`Expected one ${service} container`)
    const runningImage = docker(['inspect', '--format', '{{.Image}}', id])
    if ((service === 'app' || service === 'migrate') && runningImage !== image) throw new Error(`${service} image ID mismatch`)
    return [service, { id, image: runningImage }]
  }))
  const port = () => {
    const match = /^127\.0\.0\.1:(\d+)$/.exec(dc(['port', 'caddy', '443']))
    if (!match) throw new Error('Expected loopback TLS endpoint')
    return `https://localhost:${match[1]}`
  }
  return {
    project, token,
    sql: (sql: string) => dc(['exec', '-T', 'db', 'psql', '-XqAt', '-U', 'fukulow', '-d', 'fukulow', '-v', 'ON_ERROR_STOP=1'], sql, 120_000),
    start() {
      for (const pin of startupComposeImages(dc(['config', '--format', 'json']))) docker(['image', 'inspect', pin])
      if (linux) linux.start()
      else dc(['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '120'], undefined, 125_000)
      return new URL(port())
    },
    check: () => ({ containers: check(), upstream: port() }),
    stop() {
      try { dc(['down', '--volumes', '--remove-orphans', '--timeout', '3'], undefined, 20_000) }
      catch { removeOwnedProject(project) }
      if (remainingResources(project).length) removeOwnedProject(project)
    },
  }
}
