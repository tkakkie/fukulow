import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { partitionScenarios, runClientScenarioAsync } from '../scripts/realtime-scenarios'
import { scenarios as all, controllerClient, flush, ready, record } from './sync-test-helpers'
import { connectRealtime, type SocketLike } from './realtime'
import { clearMessageFormatCache, tokenizeMessageBody } from './message-format'
import * as api from './api'

// Proposed fixtures (not implemented yet) are validated by realtime-fixtures and listed here as skipped.
const { running: scenarios, proposed } = partitionScenarios(all)

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('controller shared client fixtures with fake transport and timers', () => {
  it.each(scenarios)('$id', async scenario => {
    const client = controllerClient({}, scenario.steps.some(s => s.input.type === 'load_main_timeline' || s.input.type === 'open_topic'),
      scenario.steps.some(s => s.input.type === 'open_reply_chain'), scenario.steps.some(s => s.input.type === 'load_unread'))
    expect(await runClientScenarioAsync(scenario, client)).toEqual([])
    await client.sync.close()
    expect(vi.getTimerCount()).toBe(0)
  })
  it.skip.each(proposed.map(s => ({ ...s, owners: s.proposed!.owner.join(', ') })))('proposed: $id (owner $owners)', () => {})
  it('runs every implemented client fixture through controller transports and timers', async () => {
    expect(scenarios.length).toBeGreaterThan(0)
    for (const scenario of scenarios) {
      const client = controllerClient({}, scenario.steps.some(s => s.input.type === 'load_main_timeline' || s.input.type === 'open_topic'),
        scenario.steps.some(s => s.input.type === 'open_reply_chain'), scenario.steps.some(s => s.input.type === 'load_unread'))
      expect(await runClientScenarioAsync(scenario, client), scenario.id).toEqual([])
      await client.sync.close()
    }
  })
  it('fails the Membership-check fixtures for a controller that never checks after a handshake failure', async () => {
    const checks = scenarios.filter(s => s.steps.some(step => step.input.type === 'membership_check_result'))
    expect(checks.length).toBeGreaterThan(0)
    for (const scenario of checks) {
      const client = controllerClient({ checkMembership: undefined })
      expect((await runClientScenarioAsync(scenario, client)).join('\n'), scenario.id).toContain('membership_check')
      await client.sync.close()
    }
  })
})

it('reconnect full jitter stays in range and capped across repeated failures including the first 4008', async () => {
  for (const random of [0, 0.25, 0.999999]) {
    const client = controllerClient({ random: () => random })
    await ready(client)
    for (let attempt = 0; attempt < 12; attempt++) {
      const count = client.sockets.length
      const effects = await client.feed({ type: 'socket_closed', code: 4008 })
      const wait = effects.find(e => e.type === 'wait')!
      const cap = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5))
      expect(wait).toMatchObject({ purpose: 'reconnect_backoff', ms: Math.floor(random * cap) })
      expect(Number(wait.ms)).toBeGreaterThanOrEqual(0)
      expect(Number(wait.ms)).toBeLessThan(cap)
      expect(client.sockets).toHaveLength(count)
      await client.feed({ type: 'timer_elapsed', respond_to: wait })
      await client.feed({ type: 'connection_ready' })
    }
    await client.sync.close()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('reconnect jitter resets only on confirmed subscription and cancels timers on terminal close or replacement', async () => {
  for (const end of ['close', 'replace', '4001', '4003']) {
    const client = controllerClient({ random: () => 0.5 })
    await ready(client)
    for (const ms of [250, 500, 1000]) {
      const wait = (await client.feed({ type: 'socket_closed', code: 1001 })).find(e => e.type === 'wait')!
      expect(wait.ms).toBe(ms)
      await client.feed({ type: 'timer_elapsed', respond_to: wait })
      await client.feed({ type: 'connection_ready' })
    }
    await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 100 })
    const wait = (await client.feed({ type: 'socket_closed', code: 1011 })).find(e => e.type === 'wait')!
    expect(wait.ms).toBe(250)
    if (end === 'close') await client.sync.close()
    else if (end === 'replace') await client.sync.replaceSession('other')
    else {
      await client.feed({ type: 'timer_elapsed', respond_to: wait })
      await client.feed({ type: 'connection_ready' })
      const effects = await client.feed({ type: 'socket_closed', code: Number(end) })
      expect(effects.some(e => e.type === 'wait' || e.type === 'connect')).toBe(false)
    }
    const count = client.sockets.length
    await client.feed({ type: 'timer_elapsed', respond_to: wait })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(client.sockets).toHaveLength(count)
    await client.sync.close()
    expect(vi.getTimerCount()).toBe(0)
  }
})

it('injected reconnect randomness never changes deterministic fill backoff', async () => {
  const random = vi.fn(() => 0.125)
  const client = controllerClient({ random })
  await ready(client)
  const grace = (await client.feed({ type: 'message', kind: 'create', seq: (record(102)).created_seq, channel: 'A', message: record(102) })).find(e => e.type === 'wait')!
  const fill = (await client.feed({ type: 'timer_elapsed', respond_to: grace })).find(e => e.type === 'fetch_history')!
  const wait = (await client.feed({ type: 'history_failed', respond_to: fill, status: 'network' })).find(e => e.type === 'wait')!
  expect(wait).toMatchObject({ purpose: 'fill_backoff', ms: 500 })
  expect(random).not.toHaveBeenCalled()
  await client.sync.close()
})

it('controller ignores malformed wire events and processes later valid events on the same socket', async () => {
  const socket: SocketLike = { send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null }
  const client = controllerClient({ connect: handlers => connectRealtime(handlers, () => socket) })
  await client.sync.start()
  socket.onopen?.()
  const latest = (await client.feed({ type: 'watch', channel: 'A' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: latest, messages: [record(100)], has_more: true })
  const snapshot = client.sync.get()
  for (const event of [
    { type: 'message' }, { type: 'message', kind: 'create', seq: 101, message: null }, { type: 'message', kind: 'create', seq: 101, message: {} },
    { type: 'message', kind: 'create', seq: ({ ...record(101), created_seq: '101' }).created_seq, message: { ...record(101), created_seq: '101' } },
    { type: 'subscribed', channel_id: 'A' },
    { history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: '100' },
    { type: 'error', channel_id: 'A' },
    { type: 'error', channel_id: {}, code: 'channel_not_found' },
  ]) {
    expect(() => socket.onmessage?.({ data: JSON.stringify(event) })).not.toThrow()
    await flush()
    expect(client.sync.get()).toEqual(snapshot)
  }
  expect(socket.close).not.toHaveBeenCalled()
  socket.onmessage?.({ data: JSON.stringify({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 100 }) })
  socket.onmessage?.({ data: JSON.stringify({ type: 'message', kind: 'create', seq: (record(101)).created_seq, message: record(101) }) })
  await flush()
  expect(client.sync.get().channels.A).toMatchObject({ state: 'ready', cursor: 101, messages: [record(100), record(101)] })
  expect(client.sync.get().connected).toBe(true)
  await client.sync.close()
  expect(socket.close).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('controller rejects saved callbacks from closed connections and cancelled reconnect timers', async () => {
  const client = controllerClient()
  await ready(client)
  const old = client.sockets[0]
  const wait = (await client.feed({ type: 'socket_closed', code: 1006 })).find(e => e.type === 'wait')!
  await client.feed({ type: 'timer_elapsed', respond_to: wait })
  await client.feed({ type: 'connection_ready' })
  const snapshot = client.sync.get()
  old.onReady(); old.onClose(4001); old.onEvent({ type: 'message', kind: 'create', seq: (record(999)).created_seq, message: record(999) })
  await client.feed({ type: 'timer_elapsed', respond_to: wait })
  expect(client.sync.get()).toEqual(snapshot)
  expect(client.sockets).toHaveLength(2)
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('controller fences prior Organization/session HTTP, socket and timer work including a 401', async () => {
  const ended = vi.fn()
  const client = controllerClient({ onSessionEnded: ended })
  await ready(client)
  const old = client.sockets[0]
  const send = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1' })).find(e => e.type === 'send')!
  const grace = (await client.feed({ type: 'message', kind: 'create', seq: (record(103)).created_seq, channel: 'A', message: record(103) })).find(e => e.type === 'wait')!
  const history = (await client.feed({ type: 'refresh', channel: 'A' })).find(e => e.type === 'fetch_history')!
  await client.sync.replaceSession('new-member')
  await flush()
  expect(send.completed).toBe(false)
  expect(history.completed).toBe(false)
  old.onClose(4001); old.onReady(); old.onEvent({ type: 'message', kind: 'create', seq: (record(999)).created_seq, message: record(999) })
  await client.feed({ type: 'send_failed', respond_to: send, status: 401 })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(999)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: history, messages: [record(999)], has_more: false })
  expect(send.completed).toBe(true)
  expect(history.completed).toBe(true)
  await client.feed({ type: 'timer_elapsed', respond_to: grace })
  expect(client.sync.get().selfId).toBe('new-member')
  expect(client.sync.get().channels).toEqual({})
  expect(ended).not.toHaveBeenCalled()
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('scheduled grace and fill backoff execute with fake time, without overlap or tight retries', async () => {
  const client = controllerClient({ graceMs: 40, delay: n => 80 * (n + 1) })
  await ready(client)
  await client.feed({ type: 'message', kind: 'create', seq: (record(103)).created_seq, channel: 'A', message: record(103) })
  const fills = () => client.allEffects.filter(e => e.type === 'fetch_history' && e.page === 'after')
  await vi.advanceTimersByTimeAsync(39)
  expect(fills()).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(fills()).toHaveLength(1)
  await client.feed({ type: 'message', kind: 'create', seq: (record(104)).created_seq, channel: 'A', message: record(104) })
  await client.feed({ type: 'history_failed', respond_to: fills()[0], status: 'network' })
  await vi.advanceTimersByTimeAsync(79)
  expect(fills()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(fills()).toHaveLength(2)
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(101), record(102), record(103), record(104)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: fills()[1], messages: [record(101), record(102), record(103), record(104)], has_more: false })
  expect(client.sync.get().channels.A.cursor).toBe(104)
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('history timeout backs off, and shutdown cancels every protocol and request timer', async () => {
  const client = controllerClient({ requestTimeoutMs: 1000 })
  await ready(client)
  const grace = (await client.feed({ type: 'message', kind: 'create', seq: (record(103)).created_seq, channel: 'A', message: record(103) })).find(e => e.type === 'wait')!
  await client.feed({ type: 'timer_elapsed', respond_to: grace })
  await vi.advanceTimersByTimeAsync(1000)
  expect(client.allEffects.some(e => e.type === 'wait' && e.purpose === 'fill_backoff')).toBe(true)
  void client.sync.getTimeline('A').send('still sending')
  await client.sync.close()
  await flush()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(client.sync.get().running).toBe(false)
})

it('failed connection construction uses bounded reconnect backoff', async () => {
  let attempts = 0
  const client = controllerClient({ random: () => 0.999999, connect: () => { attempts++; throw new Error('offline') } })
  await client.sync.start()
  expect(attempts).toBe(1)
  await vi.advanceTimersByTimeAsync(499)
  expect(attempts).toBe(2)
  await vi.advanceTimersByTimeAsync(998)
  expect(attempts).toBe(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(attempts).toBe(3)
  await client.sync.close()
})

it('async fixture runner detects incorrect observations instead of accepting an empty client', async () => {
  const scenario = structuredClone(scenarios.find(s => s.id === 'echo-before-ack')!)
  const last = scenario.steps.at(-1)!
  last.observe = { channels: { A: { pending: [{ client_message_id: 'c1', state: 'sending' }] } } }
  const client = controllerClient()
  const failures = await runClientScenarioAsync(scenario, client)
  expect(failures).toHaveLength(1)
  expect(failures[0]).toContain('pending')
  await client.sync.close()
})

it('same-connection stale subscription replies cannot confirm or refuse a later watch', async () => {
  const client = controllerClient()
  await client.feed({ type: 'session_start' })
  await client.feed({ type: 'connection_ready' })
  const history = (await client.feed({ type: 'watch', channel: 'A' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: history, messages: [record(100)], has_more: true })
  // First subscribe is still awaiting its reply while the user changes selection twice.
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 0 })
  expect(client.sync.get().channels.A.state).toBe('loading')
  expect(client.sync.get().channels.A.cursor).toBe(100)
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 100 })
  expect(client.sync.get().channels.A.state).toBe('ready')
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  await client.feed({ type: 'error_event', channel: 'A', code: 'channel_not_found' })
  expect(client.sync.get().channels.A.state).toBe('loading')
  await vi.advanceTimersByTimeAsync(500)
  await client.feed({ type: 'connection_ready' })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 100 })
  expect(client.sync.get().channels.A.state).toBe('ready')
  await client.sync.close()
})

it('throwing control writes close the failed transport before reconnecting', async () => {
  const client = controllerClient()
  await ready(client)
  const socket = client.sockets[0]
  socket.connection.send = () => { throw new Error('send failed') }
  await client.sync.unwatch('A')
  expect(client.sync.get().connected).toBe(false)
  await vi.advanceTimersByTimeAsync(500)
  expect(socket.closed).toBe(true)
  expect(client.sockets).toHaveLength(2)
  await client.sync.close()
})

it('connection lifetime is independent of observers and an unavailable timeline does not accept a send', async () => {
  const client = controllerClient()
  await ready(client)
  const unsubscribe = client.sync.subscribe(vi.fn())
  unsubscribe()
  expect(client.sockets[0].closed).toBe(false)
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  await client.feed({ type: 'error_event', channel: 'A', code: 'subscription_limit' })
  expect(await client.sync.getTimeline('A').send('keep this text')).toBe(false)
  expect(client.allEffects.filter(e => e.type === 'send')).toEqual([])
  await client.sync.close()
  expect(client.sockets[0].closed).toBe(true)
})

it('controller repeated watch clamp unwatch stays below the 256 server subscription limit', async () => {
  const client = controllerClient()
  await ready(client)
  const active = new Set(['A'])
  const socket = client.sockets[0].connection
  const write = socket.send
  socket.send = message => {
    if (message.type === 'subscribe') active.add(message.channel_id)
    else active.delete(message.channel_id)
    expect(active.size).toBeLessThanOrEqual(256)
    write(message)
  }
  for (let n = 0; n < 257; n++) {
    const channel = `clamp-${n}`
    const latest = (await client.feed({ type: 'watch', channel })).find(e => e.type === 'fetch_history')!
    await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100, channel)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: latest, messages: [record(100, channel)], has_more: false })
    expect(active.size).toBe(2)
    await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel, caught_up_seq: 0 })
    await client.sync.unwatch(channel)
    expect(active).toEqual(new Set(['A']))
  }
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('clears the whole formatting cache including older versions on newly learned Delete, but not on already-known tombstones (C1)', async () => {
  const client = controllerClient()
  await ready(client)
  clearMessageFormatCache()

  // Cache v1 body, then Edit to v2 and cache v2 body
  const v1 = tokenizeMessageBody('m100', undefined, false, record(100).id)
  expect(tokenizeMessageBody('m100', undefined, false, record(100).id)).toBe(v1)
  const edited = { ...record(100), version: 101, body: 'edited v2', edited_at: '2026-01-01T00:01:00Z' }
  await client.feed({ type: 'message', kind: 'edit', seq: 101, channel: 'A', message: edited })
  const v2 = tokenizeMessageBody('edited v2', undefined, false, record(100).id)
  expect(tokenizeMessageBody('edited v2', undefined, false, record(100).id)).toBe(v2)

  const unrelated = tokenizeMessageBody('surviving live body')

  // Newly learned Delete must clear both v1 and v2 from the formatting cache
  const tombstone = { ...record(100), version: 102, deleted: true, body: undefined, mentions: undefined }
  await client.feed({ type: 'message', kind: 'delete', seq: 102, channel: 'A', message: tombstone })

  // A page containing already-known tombstones (even when stateChanged is true) must NOT clear the cache
  const live = tokenizeMessageBody('surviving live body')
  expect(live).not.toBe(unrelated)
  await client.sync.settleHistory('A', [tombstone, record(103)])
  expect(tokenizeMessageBody('surviving live body')).toBe(live)

  expect(tokenizeMessageBody('m100', undefined, false, record(100).id)).not.toBe(v1)
  expect(tokenizeMessageBody('edited v2', undefined, false, record(100).id)).not.toBe(v2)

  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps unrelated formatted bodies when full Reaction and version maps evict a projection tombstone', async () => {
  const client = controllerClient()
  await ready(client)
  const message = record(1)
  const tombstone = { ...message, version: 2, deleted: true, body: undefined, mentions: undefined }
  const fill = Array.from({ length: 1500 }, (_, index) => {
    const seq = index + 101
    return { ...record(seq), version: seq + 1500, reactions_version: seq + 3000, reactions: [] }
  })
  const format = () => tokenizeMessageBody(message.body, message.mentions, false, message.id)
  const formatUnrelated = () => tokenizeMessageBody('unrelated', undefined, false, record(100).id)

  await client.sync.settleHistory('A', fill)
  const deleted = format()
  const unrelatedBeforeDelete = formatUnrelated()
  await client.sync.settleHistory('A', [tombstone])
  const surviving = formatUnrelated()
  expect(surviving).not.toBe(unrelatedBeforeDelete)

  await client.sync.settleHistory('A', fill)
  await client.sync.settleHistory('A', [tombstone])
  expect(formatUnrelated()).toBe(surviving)
  expect(format()).not.toBe(deleted)

  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('clears the formatting cache when a send retry ack delivers the first tombstone, and does not clear again on the later Delete event (C1)', async () => {
  const client = controllerClient()
  await ready(client)
  clearMessageFormatCache()

  const cached = tokenizeMessageBody('secret retry body', undefined, true, 'cm-retry-tombstone')
  expect(tokenizeMessageBody('secret retry body', undefined, true, 'cm-retry-tombstone')).toBe(cached)

  const sendEffect = (await client.feed({
    type: 'user_send',
    channel: 'A',
    client_message_id: 'cm-retry-tombstone',
    body: 'secret retry body',
  })).find(e => e.type === 'send')!

  const tombstone = {
    ...record(101),
    sender: 'me',
    client_message_id: 'cm-retry-tombstone',
    version: 102,
    deleted: true,
    body: undefined,
    mentions: undefined,
  }
  const unrelated = tokenizeMessageBody('surviving after ack tombstone')
  await client.feed({ type: 'ack', respond_to: sendEffect, channel: 'A', message: tombstone })

  // Later Delete event for the same already-known tombstone must NOT clear the cache again
  const surviving = tokenizeMessageBody('surviving after ack tombstone')
  expect(surviving).not.toBe(unrelated)
  await client.feed({ type: 'message', kind: 'delete', seq: 102, channel: 'A', message: tombstone })
  expect(tokenizeMessageBody('surviving after ack tombstone')).toBe(surviving)

  expect(tokenizeMessageBody('secret retry body', undefined, true, 'cm-retry-tombstone')).not.toBe(cached)

  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})
