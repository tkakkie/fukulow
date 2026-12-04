import { expect, it, vi } from 'vitest'
import { historyObservation, type Result } from './api'
import { createCore } from './core-wasm'
import { fixtureUuid } from '../scripts/client-core-ids'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { createSession } from './session'

const previous = '00000000-0000-4000-8000-000000000515'
const fresh = fixtureUuid('fresh generation')

function previousControllerDecision(result: Result<unknown>, stale: boolean, known?: string) {
  if (stale) return result.ok ? 'stale' : 'ignored'
  if (result.ok) {
    const data = result.data
    if (data && typeof data === 'object' && 'history_generation' in data && typeof data.history_generation === 'string') {
      return known !== undefined && known !== data.history_generation ? 'reset' : 'accepted'
    }
  } else if (result.kind === 'http' && result.status === 409 && result.error === 'history_generation_changed') {
    return 'reset'
  }
  return 'ignored'
}

it('matches the previous Session generation decision across results and issue epochs', () => {
  const selfId = fixtureUuid('me')
  const results: Result<unknown>[] = [
    ok({ history_generation: previous }), ok({ history_generation: fresh }),
    ok({}), ok({ history_generation: null }), ok(undefined),
    { ok: false, kind: 'http', status: 409, error: 'history_generation_changed' },
    { ok: false, kind: 'http', status: 409, error: 'snapshot_expired' },
    { ok: false, kind: 'http', status: 404, error: 'history_generation_changed' },
    { ok: false, kind: 'http', status: 401 },
    { ok: false, kind: 'network', error: 'history_generation_changed' },
  ]
  for (const known of [undefined, previous]) {
    for (const stale of [false, true]) {
      for (const result of results) {
        const core = createCore(selfId)
        core.step({ type: 'session_start', selfId })
        const issue = core.historyIssue()
        if (stale) core.step({ type: 'history_generation' })
        if (known !== undefined) core.step({ type: 'history_generation', generation: known })
        const epoch = core.get().historyEpoch
        const expected = previousControllerDecision(result, stale, known)
        const out = core.step({
          type: 'observe_history_generation', issue, lifetime: 'current', result: historyObservation(result),
        })
        expect(out.historyObservation).toBe(expected)
        expect(core.get().historyEpoch).toBe(epoch + Number(expected === 'reset'))
      }
    }
  }
})

it('a stale Channel list cannot install rows across a history reset', async () => {
  const net = fakeNetwork()
  const session = createSession({ selfId: 'me', onEnded: () => {}, ...net.options() })
  try {
    await settle()
    expect(net.lists).toHaveLength(1)
    session.sync.observeHistoryGeneration(previous)
    session.sync.observeHistoryGeneration(fresh)
    net.lists[0].resolve(ok({ history_generation: previous, channels: [channel('A')] }))
    await settle()
    expect(session.sync.get()).toMatchObject({ historyGeneration: fresh, historyEpoch: 1 })
    expect(session.channels.get().channels).toEqual([])
  } finally {
    session.close()
  }
})

it('a Channel list conflict from a replaced Account Session cannot reset history', async () => {
  const net = fakeNetwork()
  const account = new AbortController()
  const session = createSession({ selfId: 'me', onEnded: () => {}, ...net.options(), accountSignal: account.signal })
  try {
    session.sync.observeHistoryGeneration(previous)
    await settle()
    expect(net.lists).toHaveLength(1)
    const socket = net.socket
    account.abort()
    net.lists[0].resolve({ ok: false, kind: 'http', status: 409, error: 'history_generation_changed' })
    await settle()
    expect(session.sync.get()).toMatchObject({ running: true, historyGeneration: previous, historyEpoch: 0 })
    expect(net.socket).toBe(socket)
  } finally {
    session.close()
  }
})

it('a current send generation conflict resets history and leaves the send unknown', async () => {
  const net = fakeNetwork()
  const session = createSession({ selfId: 'me', onEnded: () => {}, ...net.options() })
  const failures: unknown[] = []
  const stop = session.sync.onInput(input => {
    if (input.type === 'send_failed') failures.push(input.status)
  })
  try {
    await session.sync.watch('A')
    const sent = session.sync.getTimeline('A').send('pending')
    net.sends[0].resolve({ ok: false, kind: 'http', status: 409, error: 'history_generation_changed' })
    await sent
    expect(session.sync.get().historyEpoch).toBe(1)
    expect(failures).toEqual([409])
    expect(session.sync.get().channels.A.pending[0].state).toBe('unknown')
  } finally {
    stop()
    session.close()
  }
})

it('the Session does not observe the generation carried by a stale late send ACK', async () => {
  vi.useFakeTimers()
  const net = fakeNetwork()
  const options = net.options()
  const session = createSession({ ...options, selfId: 'me', onEnded() {}, sync: { ...options.sync, requestTimeoutMs: 100 } })
  try {
    net.pages.A = ok({ history_generation: previous, as_of_seq: 100, observed_seq: 100, messages: [record(100)], has_more: false })
    net.socket.onReady()
    await session.sync.watch('A')
    const timeline = session.sync.getTimeline('A')
    const observer = vi.fn()
    timeline.sendObserved('pending', observer)
    await vi.advanceTimersByTimeAsync(100)
    net.subscribed('A', 90)
    await settle()
    const before = session.sync.get()
    net.sends[0].resolve(ok({ ...record(101), history_generation: fresh, sender: 'me',
      client_message_id: net.sends[0].body.client_message_id }))
    await settle()
    expect(session.sync.get()).toMatchObject({ historyGeneration: previous, historyEpoch: before.historyEpoch })
    expect(timeline.get().messages.map(message => message.id)).toEqual([record(100).id])
    expect(timeline.get().pending[0]).toMatchObject({ retryable: true })
    expect(observer.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'unknown'])
  } finally {
    session.close()
    vi.useRealTimers()
  }
})
