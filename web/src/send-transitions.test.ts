import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelEventPage, Message, MessagePage, Result } from './api'
import type { SendTransition } from './protocol-types'
import type { RealtimeHandlers } from './realtime'
import { createSync, type TimelineApi } from './sync'
import { flush, record } from './sync-test-helpers'

const generation = record(100).history_generation
const timeoutMs = 100
const refusal = { ok: false, kind: 'http', status: 413 } as const
const ok = <T>(data: T): Result<T> => ({ ok: true, data })
const canonical = (client_message_id: string, seq = 101): Message =>
  ({ ...record(seq), client_message_id, sender: 'me' })

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

function hold<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse })
  return { promise, resolve, reject }
}

async function boot(nextHistory?: Promise<Result<MessagePage>>) {
  let id = 0
  let socket!: RealtimeHandlers
  const pending: ReturnType<typeof hold<Result<Message>>>[] = []
  const fills: ReturnType<typeof hold<Result<ChannelEventPage>>>[] = []
  let history = [record(100)]
  const readHistory = async () => ok({ history_generation: generation, as_of_seq: 100, observed_seq: 100, messages: history, has_more: false })
  const listMessages = vi.fn<TimelineApi['listMessages']>(readHistory)
  if (nextHistory) listMessages.mockImplementationOnce(readHistory).mockReturnValueOnce(nextHistory)
  const post = vi.fn<TimelineApi['sendMessage']>(() => {
    const request = hold<Result<Message>>()
    pending.push(request)
    return request.promise
  })
  const ended = vi.fn()
  const sync = createSync({
    selfId: 'me', newId: () => `send-${++id}`, requestTimeoutMs: timeoutMs, onSessionEnded: ended,
    connect(handlers) { socket = handlers; return { send() {}, close() {} } },
    api: {
      sendMessage: post,
      listMessages,
      listChannelEvents() {
        const request = hold<Result<ChannelEventPage>>()
        fills.push(request)
        return request.promise
      },
    },
  })
  await sync.start()
  socket.onReady()
  await sync.watch('A')
  const timeline = sync.getTimeline('A')
  const event = (message: Message) => ({ type: 'message', kind: 'create', seq: message.created_seq, message } as const)
  return {
    sync, timeline, post, pending, ended, listMessages,
    echo: (message: Message) => socket.onEvent(event(message)),
    subscribed: (caught_up_seq: number) => socket.onEvent({ type: 'subscribed', channel_id: 'A', caught_up_seq, history_generation: generation }),
    lose: () => socket.onEvent({ type: 'channel_access_lost', channel_id: 'A' }),
    async history(message: Message) { history = [record(100), message]; await timeline.loadLatest() },
    async replay(message: Message) {
      socket.onEvent({ type: 'subscribed', channel_id: 'A', caught_up_seq: message.created_seq, history_generation: generation })
      fills[0].resolve(ok({ history_generation: generation, has_more: false, events: [event(message)] }))
      await flush()
    },
  }
}

it.each(['echo', 'replay', 'history', 'projection'])('publishes one per-send proof before records in both ACK/%s orders', async proof => {
  for (const ackFirst of [true, false]) {
    const c = await boot()
    try {
      const order: string[] = []
      c.sync.subscribe((_channels, records) => {
        if (records?.get('A')?.some(m => m.sender === 'me')) order.push('records')
      })
      const first = vi.fn((transition: SendTransition) => {
        if (transition.confirmation === 'confirmed') order.push('confirmed')
      })
      const second = vi.fn<((transition: SendTransition) => void)>()
      const one = c.timeline.sendObserved('first', first)
      const two = c.timeline.sendObserved('second', second)
      expect(one).toMatchObject({ status: 'queued', client_message_id: 'send-1' })
      expect(two).toMatchObject({ status: 'queued', client_message_id: 'send-2' })
      expect(first).toHaveBeenCalledExactlyOnceWith({ channel_id: 'A', client_message_id: 'send-1', admission: 'awaiting', confirmation: 'unconfirmed' })
      const message = canonical('send-1')
      await c.sync.settleHistory('A', [{ ...message, sender: 'other' }])
      expect(first).toHaveBeenCalledTimes(1)
      expect(second).toHaveBeenCalledTimes(1)
      if (ackFirst) {
        c.pending[0].resolve(ok(message))
        await flush()
        expect(c.sync.get().channels.A.cursor).toBe(100)
      }
      if (proof === 'projection') {
        await c.sync.settleHistory('A', [message, message])
        if (!ackFirst) expect(order).toEqual(['confirmed'])
      } else if (proof === 'echo') c.echo(message)
      else if (proof === 'history') await c.history(message)
      else await c.replay(message)
      expect(c.sync.get().channels.A.cursor).toBe(proof === 'echo' || proof === 'replay' ? 101 : 100)
      if (!ackFirst) {
        c.pending[0].resolve(ok({ ...message, version: 106, body: 'canonical edit' }))
        await flush()
        expect(c.timeline.get().messages.at(-1)).toMatchObject({ version: 106, body: 'canonical edit' })
      }
      c.echo(message)
      expect(order.slice(0, 2)).toEqual(['confirmed', 'records'])
      expect(first.mock.calls.map(([delta]) => delta)).toEqual([
        { channel_id: 'A', client_message_id: 'send-1', admission: 'awaiting', confirmation: 'unconfirmed' },
        { channel_id: 'A', client_message_id: 'send-1', admission: 'admitted', confirmation: 'confirmed', message_id: message.id },
      ])
      expect(second).toHaveBeenCalledTimes(1)
      c.pending[1].resolve(refusal)
      await flush()
      expect(second).toHaveBeenLastCalledWith({ channel_id: 'A', client_message_id: 'send-2', admission: 'refused', confirmation: 'unconfirmed' })
    } finally { await c.sync.close() }
  }
})

it.each([true, false])('retains the observer for unknown and settles only once with echo-first=%s', async echoFirst => {
  const c = await boot()
  try {
    const observer = vi.fn<(transition: SendTransition) => void>()
    c.timeline.sendObserved('pending', observer)
    if (echoFirst) c.echo(canonical('send-1'))
    c.pending[0].reject(new Error('lost transport'))
    await flush()
    c.echo(canonical('send-1'))
    expect(observer.mock.calls.map(([delta]) => delta.admission)).toEqual(
      echoFirst ? ['awaiting', 'admitted'] : ['awaiting', 'unknown', 'admitted'])
  } finally { await c.sync.close() }
})

it.each([
  { field: 'ticket', mismatch: { client_message_id: 'send-2' } },
  { field: 'Channel', mismatch: { channel_id: 'B' } },
  { field: 'sender', mismatch: { sender: 'other' } },
  { field: 'client id', mismatch: { client_message_id: 'unknown-id' } },
  { field: 'reply_to', mismatch: { reply_to: null } },
])('a mismatched ACK $field leaves the same key unknown and retryable', async ({ mismatch }) => {
  const c = await boot()
  const first = vi.fn<(transition: SendTransition) => void>()
  const second = vi.fn<(transition: SendTransition) => void>()
  try {
    c.timeline.sendObserved('first', first, { reply_to: 'parent', replyRootId: 'root' })
    c.timeline.sendObserved('second', second, { reply_to: 'parent' })
    const request = c.sync.get().channels.A.pending[0].request
    const message = { ...canonical('send-1'), reply_to: 'parent', reply_root_id: 'root' }
    c.pending[0].resolve(ok({ ...message, ...mismatch }))
    await flush()
    expect(c.timeline.get().messages).toEqual([record(100)])
    expect(c.sync.get().channels.A.pending).toMatchObject([
      { clientMessageId: 'send-1', state: 'unknown' }, { clientMessageId: 'send-2', state: 'sending' },
    ])
    expect(c.sync.request(request)).toBeUndefined()
    expect(first).toHaveBeenCalledTimes(2)
    expect(first).toHaveBeenLastCalledWith({ channel_id: 'A', client_message_id: 'send-1', admission: 'unknown', confirmation: 'unconfirmed' })
    expect(second).toHaveBeenCalledTimes(1)
    const retry = c.timeline.retry('send-1')
    expect(c.post).toHaveBeenLastCalledWith('A', {
      body: 'first', client_message_id: 'send-1', history_generation: generation, reply_to: 'parent',
    })
    expect(first.mock.lastCall?.[0].admission).toBe('awaiting')
    c.pending[2].resolve(ok(message))
    await retry
    expect(first.mock.lastCall?.[0].admission).toBe('admitted')
  } finally { await c.sync.close() }
})

it('rejects mismatched send proofs', async () => {
  const c = await boot()
  const first = vi.fn<(transition: SendTransition) => void>()
  const second = vi.fn<(transition: SendTransition) => void>()
  try {
    c.timeline.sendObserved('first', first)
    c.timeline.sendObserved('second', second)
    const own = canonical('send-1')
    await c.sync.settleHistory('A', [record(100), { ...own, history_generation: '00000000-0000-4000-8000-000000000516' },
      { ...own, sender: 'other' }, { ...own, channel_id: 'B' }])
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(c.timeline.get().pending.map(p => p.clientMessageId)).toEqual(['send-1', 'send-2'])
  } finally { await c.sync.close() }
})

it('clears a timely send deadline before waiting for history reset effects', async () => {
  const history = hold<Result<MessagePage>>()
  const c = await boot(history.promise)
  const deadline = vi.fn()
  const stop = c.sync.onInput(input => {
    if (input.type === 'send_deadline') deadline(input)
  })
  try {
    const complete = vi.fn()
    const sent = c.timeline.send('pending').then(complete)
    await vi.advanceTimersByTimeAsync(timeoutMs / 2)
    c.pending[0].resolve({ ok: false, kind: 'http', status: 409, error: 'history_generation_changed' })
    await flush()
    expect(c.listMessages).toHaveBeenCalledTimes(2)
    expect(c.sync.get().channels.A.latest).toBeDefined()
    await vi.advanceTimersByTimeAsync(timeoutMs / 2)
    expect(deadline).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
    history.resolve(ok({ history_generation: generation, as_of_seq: 100, observed_seq: 100, messages: [record(100)], has_more: false }))
    await sent
    expect(complete).toHaveBeenCalledExactlyOnceWith(true)
  } finally {
    stop()
    await c.sync.close()
  }
})

it('reports retryable 503 and a refused retry with prior uncertainty separately from proof', async () => {
  const c = await boot()
  const observer = vi.fn<(transition: SendTransition) => void>()
  try {
    c.timeline.sendObserved('pending', observer)
    c.pending[0].resolve({ ok: false, kind: 'http', status: 503 })
    await flush()
    void c.timeline.retry('send-1')
    c.pending[1].resolve(refusal)
    await flush()
    expect(observer.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'unknown', 'awaiting', 'unknown'])
    expect(observer.mock.lastCall?.[0]).toMatchObject({ attempt: 'refused', confirmation: 'unconfirmed' })
    expect(c.timeline.get().pending[0]).toMatchObject({ status: 'failed', retryable: false })
    c.echo(canonical('send-1'))
    expect(observer.mock.lastCall?.[0].confirmation).toBe('confirmed')
  } finally { await c.sync.close() }
})

it('returns local receipts synchronously, tracks two sends, and retries a 429 with the original id', async () => {
  const c = await boot()
  try {
    const first = vi.fn<(transition: SendTransition) => void>()
    const second = vi.fn<(transition: SendTransition) => void>()
    expect(c.timeline.submitObserved(first)).toEqual({ status: 'locally_rejected' })
    expect(c.post).not.toHaveBeenCalled()
    c.timeline.setDraft('first')
    expect(c.timeline.submitObserved(first)).toMatchObject({ status: 'queued', client_message_id: 'send-1' })
    expect(c.timeline.composer.get().draft).toBe('')
    c.timeline.setDraft('second')
    c.timeline.submitObserved(second)
    c.pending[1].resolve(refusal)
    c.pending[0].resolve({ ok: false, kind: 'http', status: 429, retryAfterMs: 2000 })
    await flush()
    expect(first.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'throttled'])
    expect(second.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'refused'])
    await vi.advanceTimersByTimeAsync(1999)
    expect(c.post).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(c.post).toHaveBeenCalledTimes(3)
    expect(c.post.mock.calls[2]).toEqual(c.post.mock.calls[0])
    c.pending[2].resolve(ok(canonical('send-1')))
    await flush()
    expect(first.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'throttled', 'awaiting', 'admitted'])
    expect(second).toHaveBeenCalledTimes(2)
  } finally { await c.sync.close() }
})

it.each(['current', 'clamp', 'unwatch before', 'unwatch after', 'c9', 'organization', 'session'])(
  'fences a held 201 after deadline by %s lifetime', async fence => {
    const c = await boot()
    const observer = vi.fn<(transition: SendTransition) => void>()
    const records: Message[] = []
    c.sync.subscribe((_channels, added) => records.push(...(added?.get('A') ?? [])))
    try {
      const rewatch = async () => { await c.sync.unwatch('A'); await c.sync.watch('A') }
      c.timeline.sendObserved('first', observer)
      const request = c.sync.get().channels.A.pending[0].request
      if (fence === 'unwatch before') await rewatch()
      await vi.advanceTimersByTimeAsync(timeoutMs)
      expect(c.sync.request(request)).toMatchObject({ timed_out: true })
      expect(c.sync.get().channels.A.pending[0].state).toBe('unknown')
      if (fence !== 'unwatch before') expect(observer.mock.lastCall?.[0].admission).toBe('unknown')
      if (fence === 'clamp') c.subscribed(90)
      if (fence === 'unwatch after') await rewatch()
      if (fence === 'c9') { c.subscribed(100); c.lose(); await c.sync.watch('A') }
      if (fence === 'organization') await c.sync.unavailable()
      if (fence === 'session') await c.sync.replaceSession('replacement')
      await flush()
      const message = canonical('send-1')
      c.pending[0].resolve(ok(message))
      await flush()
      expect(c.sync.request(request)).toBeUndefined()
      expect(records.includes(message)).toBe(fence === 'current')
      expect(c.timeline.get().messages.includes(message)).toBe(fence === 'current')
      expect(observer.mock.calls.filter(([delta]) => delta.admission === 'admitted')).toHaveLength(fence === 'current' ? 1 : 0)
      const state = c.sync.get().channels.A?.pending[0]?.state
      expect(state).toBe(fence === 'current' || fence === 'session' ? undefined
        : fence === 'organization' || fence === 'c9' ? 'failed' : 'unknown')
    } finally { await c.sync.close() }
  },
)

it.each(['dispose', 'discard', 'revoke', 'same Session 401', 'replaced Session 401'] as const)(
  'releases send observers and respects %s after the deadline', async end => {
    const c = await boot()
    const observer = vi.fn<(transition: SendTransition) => void>()
    try {
      const receipt = c.timeline.sendObserved('pending', observer)
      if (receipt.status !== 'queued') throw new Error('Send was rejected')
      await vi.advanceTimersByTimeAsync(timeoutMs)
      if (end === 'dispose') receipt.dispose()
      if (end === 'revoke') {
        c.sync.channelAccess.revoke('A')
        c.sync.channelAccess.grant('A')
      }
      if (end === 'discard' || end === 'same Session 401') c.timeline.discard(receipt.client_message_id)
      if (end === 'replaced Session 401') await c.sync.replaceSession('new-member')
      const expected = observer.mock.calls.length
      if (end.endsWith('401')) {
        c.pending[0].resolve({ ok: false, kind: 'http', status: 401 })
        await flush()
        expect(c.ended).toHaveBeenCalledTimes(end === 'same Session 401' ? 1 : 0)
      } else {
        c.pending[0].resolve(refusal)
        await flush()
        c.echo(canonical(receipt.client_message_id))
        expect(observer).toHaveBeenCalledTimes(expected)
        expect(observer.mock.lastCall?.[0].admission).toBe(end === 'discard' ? 'closed' : 'unknown')
      }
    } finally { await c.sync.close() }
  },
)
