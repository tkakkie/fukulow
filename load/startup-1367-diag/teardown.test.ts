import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { removeOwnedStartupResources, startupDocker } from './docker-ownership.ts'
import { ownerFilter } from './ownership.ts'
import { finishStartupTeardown, startupInterruption, startupStopSignals, teardownStartup } from './teardown.ts'

const owner = 'our-run'
function clock() {
  let now = 0
  return { mono: () => now, pause: async (ms: number) => { now += ms } }
}

for (const [event, detail, reason] of [
  ...startupStopSignals.map(signal => [signal, undefined, signal] as const),
  ['disconnect', undefined, 'launcher exited before the matrix finished'],
  ['uncaughtException', new Error('failed'), 'Error: failed'],
  ['unhandledRejection', new Error('rejected'), 'Error: rejected'],
] as const) {
  test(`${event} stops the matrix and enters bounded teardown`, async () => {
    const events = new EventEmitter()
    const { signal } = startupInterruption((name, listener) => events.on(name, listener), true)
    events.emit(event, detail)
    assert.equal(signal.reason, reason)
    const sent: (NodeJS.Signals | 0)[] = []
    let alive = true
    const problems = await teardownStartup(owner, {
      processes(signal) {
        sent.push(signal)
        if (signal === 'SIGKILL') alive = false
        return alive ? ['matrix'] : []
      },
      docker: () => '',
      ...clock(),
    })
    assert.deepEqual(problems, [])
    assert.equal(sent[0], 'SIGTERM')
    assert.ok(sent.includes('SIGKILL'))
  })
}

test('Docker teardown removes only resources carrying the exact owner label', () => {
  const resources = new Map([
    ['container', new Map([['owned-c', owner], ['foreign-c', 'other']])],
    ['network', new Map([['owned-n', owner], ['foreign-n', 'other']])],
    ['volume', new Map([['owned-v', owner], ['foreign-v', 'other']])],
  ])
  const anonymous = new Set(['owned-c:/config', 'foreign-c:/config'])
  const removed: string[] = []
  const problems = removeOwnedStartupResources(args => {
    const [object, operation] = args
    const kind = object === 'ps' || object === 'rm' ? 'container' : object
    const entries = resources.get(kind)!
    if (object === 'rm' || operation === 'rm') {
      if (kind === 'container') assert.deepEqual(args.slice(0, 3), ['rm', '-f', '-v'])
      for (const id of args.slice(kind === 'container' ? 3 : 2)) {
        if (kind === 'container') anonymous.delete(`${id}:/config`)
        entries.delete(id)
        removed.push(id)
      }
      return ''
    }
    assert.deepEqual(args.slice(-2), ['--filter', `label=${ownerFilter(owner)}`])
    return [...entries].filter(([, label]) => label === owner).map(([id]) => id).join('\n')
  }, owner)
  assert.deepEqual(problems, [])
  assert.deepEqual(removed, ['owned-c', 'owned-n', 'owned-v'])
  assert.deepEqual([...resources.values()].flatMap(entries => [...entries.keys()]), ['foreign-c', 'foreign-n', 'foreign-v'])
  assert.deepEqual([...anonymous], ['foreign-c:/config'])
})

test('supervisor Docker cleanup gives a multi-container removal time to finish', () => {
  const args = ['rm', '-f', '-v', ...Array.from({ length: 12 }, (_, i) => `container-${i}`)]
  const env = { DOCKER_HOST: 'unix:///test.sock' }
  assert.equal(startupDocker(args, env, undefined, (file, passed, options) => {
    assert.equal(file, 'docker')
    assert.deepEqual(passed, args)
    assert.equal(options.env, env)
    assert.equal(options.timeout, 15_000)
    assert.equal(options.killSignal, 'SIGKILL')
    return 'removed'
  }), 'removed')
})

test('unconfirmed teardown keeps HOST-BUSY and a mismatched claim is never released', async () => {
  const problems = await teardownStartup(owner, {
    processes: () => ['matrix group still running'],
    docker: args => { if (args[0] === 'network') throw new Error('daemon unavailable'); return '' },
    ...clock(),
  })
  assert.match(problems.join('\n'), /matrix group still running[\s\S]*owned network listing failed/)
  let released = 0
  const release = () => { released++ }
  finishStartupTeardown({ confirmed: problems.length === 0, disconnected: true, ownsClaim: () => true, release })
  finishStartupTeardown({ confirmed: true, disconnected: true, ownsClaim: () => false, release })
  finishStartupTeardown({ confirmed: true, disconnected: false, ownsClaim: () => true, release })
  assert.equal(released, 0)
  finishStartupTeardown({ confirmed: true, disconnected: true, ownsClaim: () => true, release })
  assert.equal(released, 1)
})
