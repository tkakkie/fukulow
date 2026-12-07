import { afterEach, expect, it, vi } from 'vitest'
import { startupClientPlacement, ubuntuStartupStack } from './first-paint-startup-placement.ts'

const { readFileSync, writeFileSync, appendFileSync } = vi.hoisted(() =>
  ({ readFileSync: vi.fn(), writeFileSync: vi.fn(), appendFileSync: vi.fn() }))
vi.mock('node:fs', async original => ({ ...await original(), readFileSync, writeFileSync, appendFileSync,
  mkdirSync: vi.fn(), chmodSync: vi.fn() }))

const clientCpus = '1,3,5,9,11,13'
const serverCpus = '2,4,6,10,12,14'
const slice = 'fukulow796.slice'
const services = ['db', 'migrate', 'app', 'caddy']
const ids = Object.fromEntries(services.map((service, i) => [service, String(i).repeat(64)]))

function fixture() {
  const clientGroup = `/${slice}/fukulow668-fp1367.scope`
  const clientRead = (path: string) => {
    if (path === `/proc/${process.pid}/status`) return `Cpus_allowed_list:\t${clientCpus}\n`
    if (path === `/proc/${process.pid}/cgroup`) return `0::${clientGroup}\n`
    if (path === `/sys/fs/cgroup${clientGroup}/cpuset.cpus.effective`) return clientCpus
    throw new Error(`Unexpected client path ${path}`)
  }
  const pids = Object.fromEntries(services.map((service, i) => [service, process.pid + i + 1]))
  readFileSync.mockImplementation((path: string) => {
    for (const [service, pid] of Object.entries(pids)) {
      const cgroup = `/${slice}/docker-${ids[service]}.scope`
      if (path === `/proc/${pid}/status`) return `Cpus_allowed_list:\t${serverCpus}\n`
      if (path === `/proc/${pid}/cgroup`) return `0::${cgroup}\n`
      if (path === `/sys/fs/cgroup${cgroup}/cpuset.cpus.effective`) return serverCpus
    }
    return clientRead(path)
  })
  const dc = vi.fn((args: string[]) => {
    if (args[0] === 'config') return JSON.stringify({ services:
      Object.fromEntries(services.map(service => [service, { image: service }])) })
    if (args[0] === 'ps') return ids[args.at(-1)!]
    return ''
  })
  const docker = vi.fn((args: string[]) => {
    if (args[0] === 'image') return ''
    if (args[0] === 'wait') return '0'
    const service = services.find(service => ids[service] === args.at(-1))!
    return JSON.stringify([pids[service], serverCpus, slice, ids[service]])
  })
  return { dc, docker, clientRead }
}

afterEach(() => vi.resetAllMocks())

it('verifies all started services, including live migration before releasing its gate', () => {
  const { dc, docker } = fixture()
  const stack = ubuntuStartupStack('/attempt', dc, docker)
  expect(stack.override('app')).toContain(`cgroup_parent: ${slice}\n    cpuset: "${serverCpus}"`)
  const migration = stack.override('migrate')
  expect(migration).toContain('fukulow-server","migrate')
  expect(migration.match(/\$+@/g)).toEqual(['$$@'])
  stack.start()
  const commands = dc.mock.calls.map(([args]) => args)
  expect(commands.filter(([cmd]) => cmd === 'up')).toEqual([
    ['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '120', 'db'],
    ['up', '-d', '--no-build', '--pull', 'never', '--no-deps', 'migrate'],
    ['up', '-d', '--no-build', '--pull', 'never', '--wait', '--wait-timeout', '120', '--no-deps', 'app', 'caddy'],
  ])
  expect(docker.mock.calls.filter(([[cmd]]) => cmd === 'image').map(([[, , image]]) => image).sort()).toEqual([...services].sort())
  const entries = appendFileSync.mock.calls.map(([, row]) => JSON.parse(row))
  expect(entries.map(entry => entry.service)).toEqual(services)
  expect(entries.every(entry => entry.effective.join(',') === serverCpus)).toBe(true)
  const migrationReadback = appendFileSync.mock.invocationCallOrder[1]
  const gateRelease = writeFileSync.mock.invocationCallOrder[1]
  const migrationWait = docker.mock.invocationCallOrder[docker.mock.calls.findIndex(([[cmd]]) => cmd === 'wait')]
  expect(migrationReadback).toBeLessThan(gateRelease)
  expect(gateRelease).toBeLessThan(migrationWait)
})

it('refuses client scope drift or unreadable client placement', () => {
  const { clientRead } = fixture()
  expect(startupClientPlacement(clientRead).affinity.join(',')).toBe(clientCpus)
  expect(() => startupClientPlacement(path => path.endsWith('effective') ? '1-6,9-14' : clientRead(path))).toThrow(/scope effective cpuset/)
  expect(() => startupClientPlacement(path => path.endsWith('status') ? '' : clientRead(path))).toThrow(/Cpus_allowed_list/)
})

it('refuses missing images before starting Compose', () => {
  const { dc, docker } = fixture()
  docker.mockImplementationOnce(() => { throw new Error('image missing') })
  expect(() => ubuntuStartupStack('/attempt', dc, docker).start()).toThrow('image missing')
  expect(dc.mock.calls.map(([[cmd]]) => cmd)).toEqual(['config'])
  dc.mockReturnValueOnce('{"services":{}}')
  expect(() => ubuntuStartupStack('/attempt', dc, docker).start()).toThrow(/No resolved image/)
})

it.each(services)('refuses wrong or unreadable effective placement on %s', service => {
  const { dc, docker } = fixture()
  const read = readFileSync.getMockImplementation()!
  readFileSync.mockImplementation(path => path.includes(`docker-${ids[service]}.scope/`) ? '0' : read(path))
  expect(() => ubuntuStartupStack('/attempt', dc, docker).start()).toThrow(/INVALID placement/)
  readFileSync.mockImplementation(path => {
    if (path.includes(`docker-${ids[service]}.scope/`)) throw new Error('unreadable')
    return read(path)
  })
  expect(() => ubuntuStartupStack('/attempt', dc, docker).start()).toThrow(/INVALID placement/)
  if (service === 'migrate') expect(docker.mock.calls.some(([[cmd]]) => cmd === 'wait')).toBe(false)
})

it('refuses a missing or ambiguous container and a failed migration', () => {
  const { dc, docker } = fixture()
  const compose = dc.getMockImplementation()!
  for (const invalid of ['', `${ids.migrate}\n${ids.app}`]) {
    dc.mockImplementation(args => args[0] === 'ps' && args.at(-1) === 'migrate' ? invalid : compose(args))
    expect(() => ubuntuStartupStack('/attempt', dc, docker).start()).toThrow(/one container for migrate/)
  }
  dc.mockImplementation(compose)
  const runDocker = docker.getMockImplementation()!
  docker.mockImplementation(args => args[0] === 'wait' ? '1' : runDocker(args))
  expect(() => ubuntuStartupStack('/attempt', dc, docker).start()).toThrow('Migration failed')
  expect(dc.mock.calls.some(([args]) => args[0] === 'up' && args.includes('app'))).toBe(false)
})
