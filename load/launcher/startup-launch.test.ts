import assert from 'node:assert/strict'
import test from 'node:test'
import type { Deps } from './launcher.ts'
import { parseQueue } from './queue.ts'
import { superviseStartupQueue } from './startup-launch.ts'
import { teardownPath } from '../startup-1367-diag/ownership.ts'

const queue = () => parseQueue(JSON.stringify({
  name: 'startup', chainDir: '/chain', hostBusy: '/runs/HOST-BUSY', jobs: [{
    name: 'matrix', issue: 1367, go: { date: '2026-12-09', quote: 'test' },
    worktree: '/worktree', commit: 'abc1234',
    command: ['node', 'web/scripts/first-paint-startup-matrix.ts', 'config.json', '--rehearsal'],
    out: '/runs/matrix', workloadLabel: 'io.fukulow.first-paint-startup=1367',
  }],
}))

test('a non-startup queue keeps its dependencies, workload label and spawn path', () => {
  const { q, deps, ordinarySpawns } = fixture()
  q.jobs[0].command = ['node', 'load/other.ts']
  assert.ok(deps.claim(q.hostBusy, 'existing claim'))
  const result = superviseStartupQueue(q, deps, () => assert.fail('non-startup queue used the startup supervisor'))
  assert.equal(result.queue, q)
  assert.equal(result.queue.jobs[0].workloadLabel, 'io.fukulow.first-paint-startup=1367')
  assert.equal(result.deps, deps)
  result.deps.spawn(q.jobs[0].command, { cwd: '/worktree', log: '/chain/matrix.log' })
  assert.deepEqual(ordinarySpawns, ['/chain/matrix.log'])
})

function fixture() {
  const q = queue()
  const files = new Map<string, string>()
  const ordinarySpawns: string[] = []
  const child = { done: Promise.resolve(0), alive: () => false, kill() {} }
  // The adapter uses only these launcher dependencies.
  const deps = {
    exists: path => files.has(path),
    claim: (path, content) => {
      if (files.has(path)) return false
      files.set(path, content)
      return true
    },
    read: path => files.get(path) ?? null,
    remove: path => { files.delete(path) },
    spawn: (_argv, options) => { ordinarySpawns.push(options.log); return child },
  } satisfies Pick<Deps, 'exists' | 'claim' | 'read' | 'remove' | 'spawn'>
  const adapted = () => superviseStartupQueue(q, deps as Deps, (_argv, options, supervision) => {
    assert.equal(options.log, '/chain/matrix.log')
    assert.deepEqual(supervision, { directory: '/chain/matrix-teardown', output: '/runs/matrix', claim: 'our claim' })
    return child
  })
  return { q, deps: deps as Deps, files, ordinarySpawns, adapted }
}

test('the startup launcher refuses a retained claim or one acquired while waiting', () => {
  const { q, files, adapted } = fixture()
  const { deps } = adapted()
  files.set(q.hostBusy, 'previous claim')
  assert.throws(adapted, /refusing the startup matrix/)
  assert.throws(() => deps.exists(q.hostBusy), /refusing the startup matrix/)
  assert.throws(() => deps.claim(q.hostBusy, 'our claim'), /refusing the startup matrix/)
  assert.equal(files.get(q.hostBusy), 'previous claim')
})

test('startup launcher uses the supervisor only for the matrix and checks teardown before release', () => {
  const { q, files, ordinarySpawns, adapted } = fixture()
  const { queue: guarded, deps } = adapted()
  assert.equal(guarded.jobs[0].workloadLabel, undefined)
  assert.equal(deps.claim(q.hostBusy, 'our claim'), true)
  deps.spawn(['gate'], { cwd: '/worktree', log: '/chain/matrix-gate.log' })
  deps.spawn(q.jobs[0].command, { cwd: '/worktree', log: '/chain/matrix.log', env: { FUKULOW_LAUNCH_SESSION: 'our run' } })
  assert.deepEqual(ordinarySpawns, ['/chain/matrix-gate.log'])
  const status = teardownPath('/chain/matrix-teardown')
  for (const record of [null, { owner: 'other', confirmed: true }, { owner: 'our run', confirmed: false }]) {
    if (record) files.set(status, JSON.stringify(record))
    assert.throws(() => deps.remove(q.hostBusy), /teardown unconfirmed/)
    assert.equal(files.get(q.hostBusy), 'our claim')
  }
  files.set(status, JSON.stringify({ owner: 'our run', confirmed: true }))
  deps.remove(q.hostBusy)
  assert.equal(files.has(q.hostBusy), false)
})
