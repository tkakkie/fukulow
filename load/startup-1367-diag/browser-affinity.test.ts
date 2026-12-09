import assert from 'node:assert/strict'
import test from 'node:test'
import { monitorChromiumAffinity, verifyChromiumAffinity, type AffinityReaders } from './browser-affinity.ts'

const cpus = [1, 3, 5]
const root = { pid: 10, parent: 1, group: 10 }
const child = { pid: 20, parent: 10, group: 10 }
const detached = { pid: 30, parent: 20, group: 30 }
const orphanInGroup = { pid: 40, parent: 1, group: 10 }
const foreign = { pid: 50, parent: 1, group: 50 }

function readers(affinity = (_pid: number, _thread: number) => '5,1,3'): AffinityReaders {
  return {
    processes: () => [detached, foreign, orphanInGroup, child, root],
    threads: pid => [pid, pid + 1],
    status: (pid, thread) => `Cpus_allowed_list:\t${affinity(pid, thread)}\n`,
  }
}

test('matching browser affinity includes every owned child and thread', () => {
  const verified: [number, number][] = []
  verifyChromiumAffinity(10, cpus, readers((pid, thread) => { verified.push([pid, thread]); return '5,1,3' }))
  assert.deepEqual(verified.sort(([a], [b]) => a - b), [
    [10, 10], [10, 11], [20, 20], [20, 21], [30, 30], [30, 31], [40, 40], [40, 41],
  ])
})

for (const target of [10, 21, 30, 40]) {
  test(`the guard rejects an affinity mismatch on thread ${target}`, () => {
    assert.throws(() => verifyChromiumAffinity(10, cpus, readers((_pid, thread) => thread === target ? '1,3' : '1,3,5')),
      new RegExp(`thread ${target}: expected 1,3,5, got 1,3`))
  })
}

test('the guard rejects an unreadable affinity or missing browser and tolerates an exited child', () => {
  assert.throws(() => verifyChromiumAffinity(10, cpus, { ...readers(), processes: () => [child] }), /leader 10 is missing/)
  const gone = Object.assign(new Error('exited'), { code: 'ENOENT' })
  assert.throws(() => verifyChromiumAffinity(10, cpus, { ...readers(), status: () => { throw gone } }), /exited/)
  verifyChromiumAffinity(10, cpus, { ...readers(), threads: pid => { if (pid === 20) throw gone; return [pid] } })
  assert.throws(() => verifyChromiumAffinity(10, cpus, readers(() => 'bad')), /invalid CPU list/)
})

test('periodic monitoring invalidates once when a child changes affinity', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let affinity = '1,3,5'
  let reads = 0
  const failures: unknown[] = []
  const stop = monitorChromiumAffinity(() => {
    reads++
    verifyChromiumAffinity(10, cpus, readers(pid => pid === 20 ? affinity : '1,3,5'))
  }, error => failures.push(error))
  assert.equal(reads, 1)
  t.mock.timers.tick(5_000)
  assert.equal(reads, 2)
  affinity = '1'
  t.mock.timers.tick(5_000)
  t.mock.timers.tick(5_000)
  assert.equal(reads, 3)
  assert.equal(failures.length, 1)
  assert.match(String(failures[0]), /Chromium CPU placement mismatch for PID 20/)
  stop()
})
