import assert from 'node:assert/strict'
import test from 'node:test'
import { verifyChromiumAffinity } from './browser-affinity.ts'

const cpus = [1, 3, 5]
const scope = '/sys/fs/cgroup/fukulow796.slice/fukulow668-fp1367-test.scope'
const gone = Object.assign(new Error('exited'), { code: 'ENOENT' })

function readers(affinity = (_pid: number, _thread: number) => '5,1,3') {
  return {
    read(path: string) {
      if (path === `${scope}/cgroup.procs`) return '30\n10\n20\n30\n40\n'
      if (path === `${scope}/cpuset.cpus.effective`) return '1,3,5\n'
      const match = /^\/proc\/(\d+)\/task\/(\d+)\/status$/.exec(path)
      assert.ok(match, path)
      return `Cpus_allowed_list:\t${affinity(Number(match[1]), Number(match[2]))}\n`
    },
    list(path: string) {
      const pid = Number(/^\/proc\/(\d+)\/task$/.exec(path)?.[1])
      assert.ok(pid)
      return [String(pid), String(pid + 1)]
    },
  }
}

test('matching browser affinity includes every owned child and thread', () => {
  const verified: [number, number][] = []
  verifyChromiumAffinity(10, 'test', cpus, readers((pid, thread) => { verified.push([pid, thread]); return '5,1,3' }))
  assert.deepEqual(verified.sort(([a], [b]) => a - b), [
    [10, 10], [10, 11], [20, 20], [20, 21], [30, 30], [30, 31], [40, 40], [40, 41],
  ])
})

for (const target of [10, 30, 40]) {
  test(`the guard rejects an affinity mismatch on thread ${target}`, () => {
    assert.throws(() => verifyChromiumAffinity(10, 'test', cpus, readers((_pid, thread) => thread === target ? '1,3' : '1,3,5')),
      new RegExp(`PID ${target} thread ${target}: expected 1,3,5, got 1,3`))
  })
}

test('the guard reports a non-leader thread narrowed to a subset', () => {
  assert.deepEqual(verifyChromiumAffinity(10, 'test', cpus, readers((_pid, thread) => thread === 21 ? '3,1' : '1,3,5')),
    [{ pid: 20, thread: 21, cpus: '1,3' }])
})

test('the guard rejects an affinity mismatch on thread 21', () => {
  assert.throws(() => verifyChromiumAffinity(10, 'test', cpus, readers((_pid, thread) => thread === 21 ? '1,6' : '1,3,5')),
    /PID 20 thread 21: expected a non-empty subset of 1,3,5, got 1,6/)
})

test('the guard rejects an empty non-leader affinity', () => {
  assert.throws(() => verifyChromiumAffinity(10, 'test', cpus, readers((_pid, thread) => thread === 21 ? '' : '1,3,5')),
    /PID 20 thread 21: expected a non-empty subset of 1,3,5, got \(empty\)/)
})

test('the guard rejects an unreadable affinity or missing browser and tolerates an exited child', () => {
  const io = readers()
  assert.throws(() => verifyChromiumAffinity(50, 'test', cpus, io), /leader 50 is missing/)
  assert.throws(() => verifyChromiumAffinity(10, 'test', cpus, {
    ...io, read: path => { if (path === '/proc/10/task/10/status') throw gone; return io.read(path) },
  }), /exited/)
  verifyChromiumAffinity(10, 'test', cpus, {
    ...io, list: path => { if (path === '/proc/20/task') throw gone; return io.list(path) },
  })
  assert.throws(() => verifyChromiumAffinity(10, 'test', cpus, readers(() => 'bad')), /invalid CPU list/)
})

test('the guard rejects a broad scope even when all observed threads match', () => {
  const io = readers()
  assert.throws(() => verifyChromiumAffinity(10, 'test', cpus, {
    ...io, read: path => path.endsWith('cpuset.cpus.effective') ? '1-6\n' : io.read(path),
  }), /scope CPU placement mismatch/)
})
