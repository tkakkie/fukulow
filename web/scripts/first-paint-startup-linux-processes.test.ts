import { expect, it } from 'vitest'
import { linuxForeignWorkers, startupLinuxWorker } from './first-paint-startup-linux-processes.ts'

it.each([
  ['/toolchains/rustc', ['renamed'], 'long title', 'rustc'],
  ['/cargo', ['cargo', 'check'], 'cargo', 'cargo'],
  ['/agy', ['agy', '-p'], 'agy', 'agy'],
  ['/opt/argon-agy/bin/worker', ['worker'], 'worker', 'agy'],
  ['/claude', ['claude', '-p'], 'claude', 'claude'],
  ['/node', ['npm run check'], 'MainThread', 'npm'],
  ['/node', ['node', '/npm/bin/npx-cli.js'], 'MainThread', 'npm'],
  ['/node', ['node', '/node_modules/vitest/vitest.mjs'], 'MainThread', 'vitest'],
  ['/node', ['node', '/playwright/cli.js', 'test'], 'MainThread', 'playwright test'],
  ['/node', ['node', '/@playwright/test/cli.js'], 'MainThread', 'playwright test'],
  ['/node', ['node', '/tools/@openai/codex/bin/codex.js', 'exec'], 'MainThread', 'codex exec'],
  ['', ['/opt/codex', 'exec'], 'codex', 'codex exec'],
  ['', ['codex', '--model', 'example', 'exec'], 'codex', 'codex exec'],
  ['/opt/docker', ['docker', 'buildx', 'build', '.'], 'docker', 'docker build'],
  ['/opt/docker-buildx', ['docker-buildx', 'build', '.'], 'docker-buildx', 'docker build'],
  ['/opt/docker-compose', ['docker-compose', 'build', 'app'], 'docker-compose', 'docker build'],
  ['/opt/docker', ['docker', 'compose', '--profile', 'caddy', 'build'], 'docker', 'docker build'],
  ['/opt/docker', ['docker', 'compose', 'up', '--no-build'], 'docker', undefined],
  ['/opt/docker', ['docker', 'compose', '--project-name', 'build', 'up', '--no-build'], 'docker', undefined],
  ['/opt/docker-compose', ['docker-compose', '--file=compose.yml', 'build'], 'docker-compose', 'docker build'],
  ['/opt/claude', ['/opt/claude', '--chrome-native-host'], 'claude', undefined],
  ['/opt/codex', ['codex', 'app-server'], 'codex', undefined],
  ['/usr/sbin/sshd', ['sshd: tomoya@pts/0'], 'sshd', undefined],
  ['/usr/bin/bash', ['-bash'], 'bash', undefined],
  ['/usr/bin/bash', ['bash', '-c', 'npm test'], 'bash', undefined],
] as const)('classifies Linux executable and argv for %s %j', (exe, argv, comm, expected) => {
  expect(startupLinuxWorker(exe, [...argv], comm)).toBe(expected)
})

function processes() {
  const stat = (pid: number, parent: number, comm: string, state = 'S', flags = 0) =>
    `${pid} (${comm}) ${state} ${[parent, 0, 0, 0, 0, flags, ...Array(12).fill(0), pid].join(' ')}\n`
  const rows = new Map([
    [1, [stat(1, 0, 'systemd'), '/sbin/init\0', '/systemd']],
    [9, [stat(9, 1, 'sshd'), 'sshd: tomoya@pts/0\0', '/sshd']],
    [10, [stat(10, 9, 'bash'), '-bash\0', '/bash']],
    [11, [stat(11, 10, 'MainThread'), 'node\0load/launch.ts\0--queue\0queue.json\0', '/node']],
    [12, [stat(12, 11, 'MainThread'), 'node\0matrix.ts\0', '/node']],
    [13, [stat(13, 12, 'MainThread'), 'node\0worker.ts\0', '/node']],
    [14, [stat(14, 13, 'docker'), 'docker\0compose\0build\0', '/docker']],
    [15, [stat(15, 10, 'MainThread'), '/mise/node\0/path/vitest.mjs\0', '']],
    [16, [stat(16, 1, 'kworker', 'I', 0x00200000), '', '']],
    [17, [stat(17, 1, 'cargo', 'Z'), '', '']],
    [18, [stat(18, 10, 'MainThread'), 'node\0/path/npm-cli.js\0', '/node']],
    [19, [stat(19, 11, 'docker'), 'docker\0logs\0', '/docker']],
  ])
  const row = (path: string) => rows.get(Number(path.split('/')[2]))
  return { rows, stat, io: {
    list: () => [...rows.keys()].map(String),
    read: (path: string) => row(path)![path.endsWith('/stat') ? 0 : 1],
    exe: (path: string) => {
      const exe = row(path)![2]
      if (!exe) throw Object.assign(new Error('Executable unreadable'), { code: 'EACCES' })
      return exe
    },
  } }
}

it('exempts the launcher and matrix descendants but finds renamed Node workers under the same shell', () => {
  const { io } = processes()
  expect(linuxForeignWorkers(12, true, io)).toEqual(['vitest (pid 15)', 'npm (pid 18)'])
  expect(() => linuxForeignWorkers(10, true, io)).toThrow(/child of load\/launch.ts/)
})

it('recognizes a launcher with --queue=file', () => {
  const { rows, io } = processes()
  rows.get(11)![1] = 'node\0load/launch.ts\0--queue=queue.json\0'
  expect(linuxForeignWorkers(12, true, io)).toEqual(['vitest (pid 15)', 'npm (pid 18)'])
})

it('only ignores racing exits, kernel threads, zombies or readable argv when exe is protected', () => {
  const { io } = processes()
  const read = io.read
  let exited = false
  io.read = (path) => {
    if (path === '/proc/15/cmdline') exited = true
    if (exited && path.startsWith('/proc/15/')) throw Object.assign(new Error('process exited'), { code: 'ENOENT' })
    return read(path)
  }
  expect(linuxForeignWorkers(12, true, io)).toEqual(['npm (pid 18)'])
  io.read = (path) => {
    if (path === '/proc/15/cmdline') throw Object.assign(new Error('cmdline denied'), { code: 'EACCES' })
    return read(path)
  }
  expect(() => linuxForeignWorkers(12, true, io)).toThrow('cmdline denied')
  io.read = path => {
    if (path === '/proc/15/cmdline') throw Object.assign(new Error('cmdline missing'), { code: 'ENOENT' })
    return read(path)
  }
  expect(() => linuxForeignWorkers(12, true, io)).toThrow('arguments unavailable')
})

it('classifies live processes by exe and comm when cmdline is empty', () => {
  const { rows, stat, io } = processes()
  rows.get(15)![1] = ''
  rows.set(20, [stat(20, 10, 'renamed'), '', '/usr/bin/cargo'])
  rows.set(21, [stat(21, 10, 'rustc'), '', ''])
  rows.set(22, [stat(22, 10, 'MainThread'), '\0/path/vitest.mjs\0', '/node'])
  expect(linuxForeignWorkers(12, true, io)).toEqual(['npm (pid 18)', 'cargo (pid 20)', 'rustc (pid 21)', 'vitest (pid 22)'])
})

it('skips IO workers before reading their argv', () => {
  const { rows, stat, io } = processes()
  rows.set(20, [stat(20, 10, 'cargo', 'S', 0x00000010), '', '/cargo'])
  const read = io.read
  io.read = path => {
    if (path === '/proc/20/cmdline') throw new Error('IO worker argv should not be read')
    return read(path)
  }
  expect(linuxForeignWorkers(12, true, io)).toEqual(['vitest (pid 15)', 'npm (pid 18)'])
})

it('fails closed when /proc, its own PID, or PID 1 is unreadable', () => {
  const { io } = processes()
  expect(() => linuxForeignWorkers(12, false, { ...io, list: () => { throw new Error('/proc denied') } })).toThrow('/proc denied')
  expect(() => linuxForeignWorkers(99, false, { ...io, list: () => [] })).toThrow(/its own PID/)
  expect(() => linuxForeignWorkers(12, false, { ...io, list: () => ['12'] })).toThrow(/read PID 1/)
})
