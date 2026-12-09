import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { browserMarker } from './ownership.ts'
import { startupCommand } from './startup-scope.ts'
import { startupProcesses } from './stop-processes.ts'

const owner = 'test'
const started = 'Wed Dec  9 15:14:21 2026'
const later = 'Wed Dec  9 16:14:21 2026'
const executable = '/path with spaces/chrome-headless-shell'
const marker = browserMarker(owner)
const missing = Object.assign(new Error('exited'), { code: 'ESRCH' })
const row = (pid: number, group: number, args: string, start = started) => ({ pid, group, args, started: start })

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'fp1367-processes-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return {
    ownership: { directory, owner },
    receipt(pid: number) { writeFileSync(join(directory, `browser-${pid}`), `${pid}\n${started}\n${executable}\n`) },
  }
}

test('Linux gives the matrix a run-specific client-only scope and leaves Mac argv intact', () => {
  const argv = ['systemd-run', '--scope', '--slice=fukulow796.slice', '--unit=original.scope', '--', 'taskset', '-c', '1,3,5,9,11,13', 'node']
  assert.equal(startupCommand(argv, owner, 'darwin'), argv)
  assert.deepEqual(startupCommand(argv, owner, 'linux'), [
    ...argv.slice(0, 3), '--unit=fukulow668-fp1367-test.scope', '--property=AllowedCPUs=1,3,5,9,11,13', ...argv.slice(4),
  ])
  assert.throws(() => startupCommand(['node'], owner, 'linux'), /requires|needs/)
})

test('Linux teardown signals only the launcher group and verified scope PIDs', t => {
  const { ownership } = fixture(t)
  const cgroup = '/fukulow796.slice/fukulow668-fp1367-test.scope'
  const read = new Map([
    [`/sys/fs/cgroup${cgroup}/cgroup.procs`, '21\n22\n23\n21\n'],
    ['/proc/21/cgroup', `0::${cgroup}\n`],
    ['/proc/22/cgroup', '0::/foreign.scope\n'],
    ['/proc/23/cgroup', `0::${cgroup}\n`],
  ])
  const signals: [number, string | number | undefined][] = []
  let exited = false
  const stop = startupProcesses(ownership, 10, () => exited, {
    platform: 'linux', macProcesses: () => assert.fail('unexpected ps'),
    readFile: path => read.get(path) ?? assert.fail(path),
    kill(pid, signal) { signals.push([pid, signal]); if (pid === 23) throw missing; return true },
  })
  assert.deepEqual(stop('SIGTERM'), ['matrix group 10', 'matrix scope PID 21'])
  exited = true
  assert.deepEqual(stop('SIGKILL'), ['matrix scope PID 21'])
  assert.deepEqual(signals, [[-10, 'SIGTERM'], [21, 'SIGTERM'], [23, 'SIGTERM'], [21, 'SIGKILL'], [23, 'SIGKILL']])
})

test('Mac teardown finds already orphaned helpers and continues after per-group failures or exits', t => {
  const { ownership, receipt } = fixture(t)
  for (const pid of [20, 30, 40, 50]) receipt(pid)
  const inventory = [
    row(11, 10, 'matrix worker'), row(21, 20, `${executable} --type=renderer`),
    row(30, 30, `${executable} ${marker}`), row(40, 40, `${executable} ${marker}`),
    row(50, 50, `${executable} ${marker}`),
  ]
  const groups: number[] = []
  const stop = startupProcesses(ownership, 10, () => true, {
    platform: 'darwin', readFile: () => assert.fail('unexpected cgroup'), macProcesses: () => inventory,
    kill(pid) {
      groups.push(pid)
      if (pid === -30) throw missing
      if (pid === -40) throw new Error('permission denied')
      return true
    },
  })
  assert.deepEqual(stop('SIGTERM'), ['matrix group 10', 'Chromium group 20', 'Chromium group 40: Error: permission denied', 'Chromium group 50'])
  assert.deepEqual(groups, [-10, -20, -30, -40, -50])
})

test('Mac teardown ignores reused PGIDs even when Chromium is the new leader', t => {
  const { ownership, receipt } = fixture(t)
  receipt(20)
  receipt(30)
  let inventory = [row(10, 10, 'matrix'), row(20, 20, `${executable} ${marker}`)]
  let exited = false
  const groups: number[] = []
  const stop = startupProcesses(ownership, 10, () => exited, {
    platform: 'darwin', readFile: () => assert.fail('unexpected cgroup'), macProcesses: () => inventory,
    kill(pid) { groups.push(pid); return true },
  })
  assert.deepEqual(stop(0), ['matrix group 10', 'Chromium group 20'])
  exited = true
  inventory = [
    row(10, 10, 'other', later), row(20, 20, `${executable} ${marker}`, later),
    row(30, 30, `${executable} ${browserMarker('other')}`),
  ]
  assert.deepEqual(stop('SIGKILL'), [])
  assert.deepEqual(groups, [-10, -20])
})
