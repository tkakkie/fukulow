import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { formatHostBusy } from '../../load/launcher/host-busy.ts'
import type { Queue } from '../../load/launcher/queue.ts'
import { startupCgroup } from '../../load/startup-1367-diag/startup-scope.ts'
import { invalidateStartupOutput, runStartupPreflight } from './first-paint-startup-preflight.ts'
import { smokeStartupQueue } from './first-paint-startup-preflight-launch.ts'
import { releaseStartupSmokeClaim, startupKillSurvivors, startupOwnedResources, startupScopePids } from './first-paint-startup-preflight-teardown.ts'
import { startupSmokeWorker } from './first-paint-startup-smoke-mode.ts'

const owner = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
function directory(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'fp1367-preflight-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('a setup failure retains logs and produces INVALID before a matrix manifest exists', async t => {
  const root = directory(t)
  const out = join(root, 'out')
  const queuePath = join(root, 'queue.json')
  const chainDir = join(root, 'chain')
  mkdirSync(chainDir)
  writeFileSync(queuePath, JSON.stringify({ name: 'diagnostic', hostBusy: join(root, 'HOST-BUSY'), chainDir,
    jobs: [{ name: 'matrix', out, issue: 1367, worktree: root, commit: '12345678',
      go: { quote: 'test only', date: '2026-12-09' }, command: ['node', 'wrong.ts', 'config.json', '--rehearsal'] }],
  }))
  await assert.rejects(runStartupPreflight(queuePath, 'measurement-user', false), /plain Node #1367 Ubuntu/)
  const receipt = join(chainDir, 'startup-preflight', 'preflight.json')
  assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).outcome, 'INVALID')
  const path = join(out, 'matrix.json')
  const result = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(result.outcome, 'INVALID')
  assert.equal(result.sampling, false)
  assert.equal(result.preflight, receipt)
  assert.equal(existsSync(join(chainDir, 'chain.log')), false)

  writeFileSync(join(out, 'partial.json'), '{"kept":true}')
  invalidateStartupOutput(out, 'extra teardown failure', receipt)
  assert.equal(readFileSync(join(out, 'partial.json'), 'utf8'), '{"kept":true}')
  assert.match(JSON.parse(readFileSync(path, 'utf8')).failure, /plain Node.*extra teardown failure/)
})

test('smoke launches share the required claim path and use separate outputs without scored gates', t => {
  const root = directory(t)
  const queue = { name: 'diagnostic', chainDir: join(root, 'chain'), hostBusy: join(root, 'HOST-BUSY'),
    jobs: [{ name: 'matrix', out: join(root, 'scored'), issue: 1367, command: ['score'], gate: ['judge'] }],
  } as Queue
  const names = ['normal', 'guard', 'hold'] as const
  const smokes = names.map(name => smokeStartupQueue(queue, join(root, name), join(root, name, 'config.json'), name))
  assert.equal(new Set(smokes.map(smoke => smoke.jobs[0].out)).size, 3)
  for (const [i, smoke] of smokes.entries()) {
    assert.equal(smoke.hostBusy, queue.hostBusy)
    assert.deepEqual(smoke.jobs[0].command.slice(-2), ['--preflight-smoke', names[i]])
    assert.equal(smoke.jobs[0].gate, undefined)
  }
  assert.deepEqual(queue.jobs[0].command, ['score'])
})

test('a mismatched fault token cannot enable injection in a scored or Mac worker', () => {
  const env = { FUKULOW_LAUNCH_SESSION: owner, FUKULOW_STARTUP_OUTPUT: '/run/out', FIRST_PAINT_OUT: '/run/out/capture',
    FUKULOW_STARTUP_TEARDOWN: '/run/teardown', FIRST_PAINT_STARTUP_SMOKE: `${owner}:guard`,
    FIRST_PAINT_RUNS: '0', FIRST_PAINT_WARMUP: '0', FIRST_PAINT_STARTUP_WORKER: '0', FIRST_PAINT_STARTUP_MODE: '--rehearsal',
  }
  assert.equal(startupSmokeWorker(env, 'linux'), 'guard')
  assert.equal(startupSmokeWorker({ ...env, FIRST_PAINT_STARTUP_SMOKE: '' }, 'linux'), undefined)
  for (const invalid of [{ FIRST_PAINT_RUNS: '5' }, { FUKULOW_LAUNCH_SESSION: other }, { FIRST_PAINT_OUT: '/scored/round' }]) {
    assert.throws(() => startupSmokeWorker({ ...env, ...invalid }, 'linux'), /disposable/)
  }
  assert.throws(() => startupSmokeWorker(env, 'darwin'), /disposable/)
})

test('claim recovery keeps unconfirmed or replaced evidence and only releases its exact claim', t => {
  const busy = join(directory(t), 'HOST-BUSY')
  const claim = formatHostBusy('smoke', ['matrix'], new Date(0), owner)
  writeFileSync(busy, claim)
  assert.throws(() => releaseStartupSmokeClaim(busy, claim, owner, false), /HOST-BUSY kept/)
  assert.equal(readFileSync(busy, 'utf8'), claim)
  const replacement = formatHostBusy('smoke', ['matrix'], new Date(0), other)
  writeFileSync(busy, replacement)
  assert.throws(() => releaseStartupSmokeClaim(busy, claim, owner, true), /HOST-BUSY kept/)
  assert.equal(readFileSync(busy, 'utf8'), replacement)
  writeFileSync(busy, claim)
  releaseStartupSmokeClaim(busy, claim, owner, true)
  assert.equal(existsSync(busy), false)
})

test('claim recovery restores a replacement moved after the first ownership check', t => {
  const busy = join(directory(t), 'HOST-BUSY')
  const claim = formatHostBusy('smoke', ['matrix'], new Date(0), owner)
  const replacement = formatHostBusy('smoke', ['matrix'], new Date(1), other)
  writeFileSync(busy, claim)
  let tombstone = ''
  assert.throws(() => releaseStartupSmokeClaim(busy, claim, owner, true, (from, to) => {
    tombstone = to
    writeFileSync(`${busy}.new`, replacement)
    renameSync(`${busy}.new`, busy)
    renameSync(from, to)
  }), /changed during release/)
  assert.equal(readFileSync(busy, 'utf8'), replacement)
  assert.equal(existsSync(tombstone), false)
})

test('claim recovery preserves both claims if HOST-BUSY is acquired during restoration', t => {
  const busy = join(directory(t), 'HOST-BUSY')
  const claim = formatHostBusy('smoke', ['matrix'], new Date(0), owner)
  const replacement = formatHostBusy('smoke', ['matrix'], new Date(1), other)
  const newer = formatHostBusy('another run', ['matrix'], new Date(2), other)
  writeFileSync(busy, claim)
  let tombstone = ''
  assert.throws(() => releaseStartupSmokeClaim(busy, claim, owner, true, (from, to) => {
    tombstone = to
    writeFileSync(busy, replacement)
    renameSync(from, to)
    writeFileSync(busy, newer, { flag: 'wx' })
  }), /Could not restore HOST-BUSY. Claim retained at/)
  assert.equal(readFileSync(busy, 'utf8'), newer)
  assert.equal(readFileSync(tombstone, 'utf8'), replacement)
})

test('SIGKILL evidence distinguishes scoped survivors from a re-used matrix PID or zombie', () => {
  const matrix = { pid: 42, parent: 30, start: 5000, group: 42, ticks: 0, command: 'node', state: 'S' }
  function evidence(scopePids: string, state: string, start: number) {
    return startupKillSurvivors(owner, matrix, path => {
      if (path.endsWith('/cgroup.procs')) return scopePids
      assert.equal(path, '/proc/42/stat')
      const fields = Array(19).fill(0)
      fields[0] = 1
      fields[1] = matrix.group
      fields[18] = start
      return `42 (node) ${state} ${fields.join(' ')}\n`
    })
  }
  assert.deepEqual(evidence('', 'S', 5000), { scopePids: [], matrixPid: 42 })
  assert.deepEqual(evidence('43\n', 'S', 5001), { scopePids: [43], matrixPid: null })
  assert.deepEqual(evidence('', 'Z', 5000), { scopePids: [], matrixPid: null })
})

test('teardown evidence scopes every read and treats unreadable scope state as failure', () => {
  assert.deepEqual(startupScopePids(owner, path => {
    assert.equal(path, `/sys/fs/cgroup${startupCgroup(owner)}/cgroup.procs`)
    return '42\n45\n'
  }), [42, 45])
  assert.deepEqual(startupScopePids(owner, () => { throw Object.assign(new Error(), { code: 'ENOENT' }) }), [])
  assert.throws(() => startupScopePids(owner, () => { throw Object.assign(new Error('unreadable'), { code: 'EACCES' }) }), /unreadable/)
  const commands: string[][] = []
  const result = startupOwnedResources(owner, args => { commands.push(args); return 'id\n' })
  const filter = ['--filter', `label=io.fukulow.first-paint-startup-owner=${owner}`]
  assert.deepEqual(commands, [
    ['ps', '-aq', ...filter], ['network', 'ls', '-q', ...filter], ['volume', 'ls', '-q', ...filter],
  ])
  assert.deepEqual(result, { containers: ['id'], networks: ['id'], volumes: ['id'] })
})
