import { expect, it, vi } from 'vitest'
import type { DmListChanged } from './api-schema'
import { connectRealtime, type SocketLike } from './realtime'
import { moveEvent, record } from './protocol-test-helpers'

it('transports generated controls and events without owning reconnection policy', () => {
  const socket: SocketLike = { send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null }
  const handlers = { onReady: vi.fn(), onEvent: vi.fn(), onClose: vi.fn() }
  const open = vi.fn(() => socket)
  const connection = connectRealtime(handlers, open)
  socket.onopen?.()
  expect(handlers.onReady).toHaveBeenCalledOnce()
  connection.send({ type: 'subscribe', channel_id: 'a', after_seq: 100 })
  expect(socket.send).toHaveBeenCalledWith('{"type":"subscribe","channel_id":"a","after_seq":100}')
  for (const data of [null, 'bad json', '{"x":1}']) socket.onmessage?.({ data })
  expect(handlers.onEvent).not.toHaveBeenCalled()
  const event = { history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'a', caught_up_seq: 100 }
  socket.onmessage?.({ data: JSON.stringify(event) })
  expect(handlers.onEvent).toHaveBeenCalledWith(event)
  socket.onclose?.({ code: 4008 })
  expect(handlers.onClose).toHaveBeenCalledWith(4008)
  expect(open).toHaveBeenCalledOnce()
  const lateMessage = socket.onmessage
  connection.close()
  expect(socket.close).toHaveBeenCalledOnce()
  expect(socket.onmessage).toBeNull()
  // Any saved callback still carries its controller generation.
  expect(lateMessage).not.toBeNull()
})

it('ignores malformed payloads for every forwarded event without throwing or closing the socket', () => {
  const socket: SocketLike = { send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null }
  const handlers = { onReady: vi.fn(), onEvent: vi.fn(), onClose: vi.fn() }
  const connection = connectRealtime(handlers, () => socket)
  const message = record(101)
  const malformed: unknown[] = [null, [], true, 123, 'message', {}, { type: 'unknown' },
    { type: 'message' }, { type: 'message', kind: 'create', seq: 101, message: null }, { type: 'message', kind: 'create', seq: 101, message: [] },
    { type: 'message', kind: 'create', seq: 101, message: 'message' },
    { type: 'subscribed' }, { type: 'subscribed', channel_id: 'A' },
    { history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 1, caught_up_seq: 100 },
    ...['100', null, -1, 1.5, Infinity].map(caught_up_seq => ({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq })),
    { type: 'error' }, { type: 'error', code: 404 }, { type: 'error', code: 'channel_not_found', channel_id: {} },
  ]
  for (const field of Object.keys(message)) {
    const missing: Record<string, unknown> = { ...message }
    delete missing[field]
    malformed.push({ type: 'message', kind: 'create', seq: (missing).created_seq, message: missing })
    malformed.push({ type: 'message', kind: 'create', seq: ({ ...message, [field]: field === 'created_seq' || field === 'version' ? '101' : 123 }).created_seq, message: { ...message, [field]: field === 'created_seq' || field === 'version' ? '101' : 123 } })
  }
  for (const seq of [null, 0, -1, 1.5, Infinity]) malformed.push({ type: 'message', kind: 'create', seq: ({ ...message, created_seq: seq }).created_seq, message: { ...message, created_seq: seq } })
  for (const mentions of [null, {}, [null], [{}], [{ member_id: 'target' }], [{ member_id: 1, name: 'Name' }]])
    malformed.push({ type: 'message', kind: 'create', seq: ({ ...message, mentions }).created_seq, message: { ...message, mentions } })
  for (const data of [undefined, 1, {}, 'bad json', ...malformed.map(value => JSON.stringify(value)),
    '{"type":"message","message":{"seq":1e999}}',
    '{"type":"subscribed","channel_id":"A","caught_up_seq":1e999}']) {
    expect(() => socket.onmessage?.({ data }), String(data)).not.toThrow()
  }
  expect(handlers.onEvent).not.toHaveBeenCalled()
  expect(handlers.onClose).not.toHaveBeenCalled()
  expect(socket.close).not.toHaveBeenCalled()
  for (const event of [
    { type: 'message', kind: 'create', seq: (message).created_seq, message },
    { history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 0 },
    { type: 'error', code: 'invalid_control' },
    { type: 'error', code: 'invalid_control', channel_id: null },
    { type: 'error', code: 'channel_not_found', channel_id: 'A' },
  ]) {
    socket.onmessage?.({ data: JSON.stringify(event) })
    expect(handlers.onEvent).toHaveBeenLastCalledWith(event)
  }
  expect(handlers.onEvent).toHaveBeenCalledTimes(5)
  connection.close()
})

it('forwards Topic Messages without losing their generated topic_id', () => {
  const socket: SocketLike = { send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null }
  const handlers = { onReady: vi.fn(), onEvent: vi.fn(), onClose: vi.fn() }
  connectRealtime(handlers, () => socket)
  const event = { type: 'message', kind: 'create', seq: ({ ...record(1), topic_id: '01955bc2-4fd1-4000-8000-000000000001' }).created_seq, message: { ...record(1), topic_id: '01955bc2-4fd1-4000-8000-000000000001' } }
  socket.onmessage?.({ data: JSON.stringify(event) })
  expect(handlers.onEvent).toHaveBeenCalledWith(event)
})

it('forwards Reply chain membership when the parent is not loaded and rejects malformed Reply fields', () => {
  const socket: SocketLike = { send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null }
  const handlers = { onReady: vi.fn(), onEvent: vi.fn(), onClose: vi.fn() }
  connectRealtime(handlers, () => socket)
  const event = { type: 'message', kind: 'create', seq: ({ ...record(20), reply_to: 'unloaded-parent', reply_root_id: 'root' }).created_seq, message: { ...record(20), reply_to: 'unloaded-parent', reply_root_id: 'root' } }
  socket.onmessage?.({ data: JSON.stringify(event) })
  expect(handlers.onEvent).toHaveBeenCalledWith(event)
  handlers.onEvent.mockClear()
  for (const field of ['reply_to', 'reply_root_id']) {
    const missing: Record<string, unknown> = { ...event.message }
    delete missing[field]
    for (const message of [missing, { ...event.message, [field]: 123 }]) socket.onmessage?.({ data: JSON.stringify({ type: 'message', kind: 'create', seq: (message).created_seq, message }) })
  }
  expect(handlers.onEvent).not.toHaveBeenCalled()
})

it('validates the channel-only access-loss event and rejects missing, malformed or extra fields', () => {
  const socket: SocketLike = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null }
  const onEvent = vi.fn(); const connection = connectRealtime({ onReady() {}, onClose() {}, onEvent }, () => socket)
  for (const event of [{ type: 'channel_access_lost' }, { type: 'channel_access_lost', channel_id: null },
    { type: 'channel_access_lost', channel_id: 'A', name: 'protected' }]) socket.onmessage?.({ data: JSON.stringify(event) })
  expect(onEvent).not.toHaveBeenCalled()
  socket.onmessage?.({ data: JSON.stringify({ type: 'channel_access_lost', channel_id: 'A' }) })
  expect(onEvent).toHaveBeenCalledExactlyOnceWith({ type: 'channel_access_lost', channel_id: 'A' }); connection.close()
})


it('forwards a body-free Move and rejects Move frames carrying Message state', () => {
  const socket: SocketLike = { send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null }
  const onEvent = vi.fn()
  connectRealtime({ onReady() {}, onClose() {}, onEvent }, () => socket)
  const move = moveEvent(101, 'id100')
  for (const invalid of [
    { ...move, message: record(100) },
    { type: 'message', kind: 'move', seq: 101, message: record(100) },
    { ...move, version: 100 },
    { ...move, source_topic_id: undefined },
  ]) socket.onmessage?.({ data: JSON.stringify(invalid) })
  expect(onEvent).not.toHaveBeenCalled()
  socket.onmessage?.({ data: JSON.stringify(move) })
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(move)
})

it('forwards Reaction frames with current aggregates or a tombstone', () => {
  const socket: SocketLike = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null }
  const onEvent = vi.fn()
  const connection = connectRealtime({ onReady() {}, onClose() {}, onEvent }, () => socket)
  const delta = { type: 'message', kind: 'reaction', history_generation: 'generation', channel_id: 'A',
    seq: 101, message_id: 'id1', actor_member_id: 'member', emoji: '👍', present: true, operation_id: 'operation',
    reactions_version: 103 }
  const live = { ...delta, deleted: false, reactions: [{ emoji: '👍', count: 2 }] }
  const tombstone = { ...delta, deleted: true }
  const receive = (event: unknown) => socket.onmessage?.({ data: JSON.stringify(event) })
  for (const invalid of [{ ...live, reactions_version: 100 }, { ...live, deleted: true },
    { ...live, my_reactions: ['👍'] }, { ...live, reactions: undefined }]) receive(invalid)
  expect(onEvent).not.toHaveBeenCalled()
  receive(live)
  receive(tombstone)
  expect(onEvent.mock.calls).toEqual([[live], [tombstone]])
  connection.close()
})

it('forwards canonical section generations losslessly and refuses malformed or extended notices', () => {
  const socket: SocketLike = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null }
  const onEvent = vi.fn()
  connectRealtime({ onReady() {}, onClose() {}, onEvent }, () => socket)
  const receive = (notice: unknown) => socket.onmessage?.({ data: JSON.stringify(notice) })
  for (const generation of [undefined, null, 0, '', '01', '1\n', '1.0', '-1', '9223372036854775808'])
    receive({ type: 'sections_changed', generation })
  receive({ type: 'sections_changed', generation: '1', section: { name: 'private' } })
  expect(onEvent).not.toHaveBeenCalled()
  for (const generation of ['0', '9007199254740993', '9223372036854775807']) {
    const event = { type: 'sections_changed', generation }
    receive(event)
    expect(onEvent).toHaveBeenLastCalledWith(event)
  }
  expect(onEvent).toHaveBeenCalledTimes(3)
})

it('forwards dm_list_changed with only the type key and rejects extra fields', () => {
  const socket: SocketLike = { send() {}, close() {}, onopen: null, onmessage: null, onclose: null }
  const onEvent = vi.fn()
  const connection = connectRealtime({ onReady() {}, onClose() {}, onEvent }, () => socket)
  for (const invalid of [{ type: 'dm_list_changed', channel_id: 'D' }, { type: 'dm_list_changed', extra: true }])
    socket.onmessage?.({ data: JSON.stringify(invalid) })
  expect(onEvent).not.toHaveBeenCalled()
  const event: DmListChanged = { type: 'dm_list_changed' }
  socket.onmessage?.({ data: JSON.stringify(event) })
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(event)
  connection.close()
})

it('forwards Edit and Delete state for protocol position validation', () => {
  const socket: SocketLike = { send: vi.fn(), close: vi.fn(), onopen: null, onmessage: null, onclose: null }
  const onEvent = vi.fn()
  connectRealtime({ onReady: vi.fn(), onEvent, onClose: vi.fn() }, () => socket)
  const message = record(1)
  const { body: _body, mentions: _mentions, ...identity } = message
  const edited = { ...message, version: 2, body: 'new', edited_at: '2026-01-02T00:00:00Z' }
  const deleted = { ...identity, version: 3, deleted: true }
  const events = [
    { type: 'message', kind: 'edit', seq: 2, message: edited },
    { type: 'message', kind: 'edit', seq: 3, message: edited },
    { type: 'message', kind: 'delete', seq: 3, message: deleted },
    { type: 'message', kind: 'delete', seq: 2, message: edited },
  ]
  for (const event of events) socket.onmessage?.({ data: JSON.stringify(event) })
  expect(onEvent.mock.calls).toEqual(events.map(event => [event]))
})
