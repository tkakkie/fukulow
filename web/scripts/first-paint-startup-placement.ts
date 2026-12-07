import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cpuList } from '../../load/harness-core/cpusets.ts'
import { sets796 } from '../../load/harness-core/frequency-layout.ts'
import { checkPlacement } from '../../load/harness-core/frequency-process-placement.ts'
import { placementGateCommand, placementGateFile, placementGateMount } from '../../load/slice5/placement-gate.ts'
import { composePlacement, verifyContainer } from '../../load/slice5/ubuntu-placement.ts'
import { STARTUP_SERVICES } from './first-paint-startup-plan.ts'

export function startupClientPlacement(read?: (path: string) => string) {
  const client = checkPlacement('client', process.pid, read)
  if (cpuList(client.cpuset) !== cpuList(sets796.client)) throw new Error('Client scope effective cpuset differs from #796')
  return client
}

export function startupComposeImages(config: string, services: readonly string[] = STARTUP_SERVICES) {
  const rendered = JSON.parse(config)
  return services.map(service => {
    const image = rendered.services?.[service]?.image
    if (typeof image !== 'string' || !image.trim()) throw new Error(`No resolved image for ${service}`)
    return image
  })
}

export function ubuntuStartupStack(out: string, dc: (args: string[]) => string,
  docker: (args: string[], input?: string, timeout?: number) => string) {
  const client = startupClientPlacement()
  writeFileSync(join(out, 'client-placement.json'), JSON.stringify(client, null, 2))
  const gate = join(out, 'migration-gate')
  // The unprivileged migration UID needs to read the gate, even under a restrictive host umask.
  mkdirSync(gate)
  chmodSync(gate, 0o755)
  const up = ['up', '-d', '--no-build', '--pull', 'never']
  const wait = ['--wait', '--wait-timeout', '120']
  function verify(service: string) {
    const id = dc(['ps', '--all', '-q', service])
    if (!/^[a-f0-9]{12,64}$/.test(id)) throw new Error(`Expected one container for ${service}`)
    verifyContainer(id, 'server', entry => {
      appendFileSync(join(out, 'server-placement.jsonl'), JSON.stringify({ service, ...entry }) + '\n')
    }, (...args) => docker(args, undefined, 15_000))
    return id
  }
  return {
    override(service: string) {
      const placement = `    cgroup_parent: ${composePlacement.cgroup_parent}\n    cpuset: "${composePlacement.cpuset}"\n`
      if (service !== 'migrate') return placement
      const entrypoint = ['/bin/sh', '-c', placementGateCommand.replaceAll('$', () => '$$'), 'migrate', 'fukulow-server', 'migrate']
      return placement + `    volumes: ${JSON.stringify([`${gate}:${placementGateMount}:ro`])}\n    entrypoint: ${JSON.stringify(entrypoint)}\n`
    },
    start() {
      for (const image of new Set(startupComposeImages(dc(['config', '--format', 'json'])))) {
        docker(['image', 'inspect', image], undefined, 15_000)
      }
      dc([...up, ...wait, 'db'])
      verify('db')
      // Hold the actual migration container alive long enough to read its cgroup and its PID affinity.
      dc([...up, '--no-deps', 'migrate'])
      const migration = verify('migrate')
      writeFileSync(join(gate, placementGateFile), '', { flag: 'wx', mode: 0o644 })
      if (docker(['wait', migration], undefined, 120_000) !== '0') throw new Error('Migration failed')
      dc([...up, ...wait, '--no-deps', 'app', 'caddy'])
      verify('app')
      verify('caddy')
    },
  }
}
