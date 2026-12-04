import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { controllerClient, ready, record } from './sync-test-helpers'
import * as api from './api'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('controller keeps admission 503 retryable and retries manually with the same key', async () => {
  const message = { ...record(101), sender: 'me', client_message_id: 'c1', body: 'hello' }
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0, observed_seq: ([record(100)]).at(-1)?.created_seq ?? 0,  messages: [record(100)], has_more: true }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'send admission unavailable' }), {
      status: 503, headers: { 'Retry-After': '3' },
    }))
    .mockResolvedValueOnce(new Response(JSON.stringify(message), { status: 201 }))
  const client = controllerClient({ api: { listChannelEvents: async () => ({ ok: false, kind: 'network' }),
    listMessages: (channel, query) => api.listMessages('o', channel, query, fetchMock),
    sendMessage: (channel, body) => api.sendMessage('o', channel, body, fetchMock),
  } })
  await client.sync.start()
  await client.feed({ type: 'connection_ready' })
  await client.sync.watch('A')
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 100 })
  await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1', body: 'hello' })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(client.sync.get().channels.A.pending[0].state).toBe('unknown')
  expect(client.sync.getTimeline('A').get().pending[0]).toMatchObject({ clientMessageId: 'c1', retryable: true })
  await vi.advanceTimersByTimeAsync(3_000)
  expect(fetchMock).toHaveBeenCalledTimes(2)
  await client.sync.getTimeline('A').retry('c1')
  expect(fetchMock).toHaveBeenCalledTimes(3)
  for (const [path, init] of fetchMock.mock.calls.slice(1)) {
    expect(path).toBe('/api/v1/orgs/o/channels/A/messages')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(init?.body as string)).toEqual({ history_generation: '00000000-0000-4000-8000-000000000515', client_message_id: 'c1', body: 'hello' })
  }
  expect(client.sync.getTimeline('A').get().pending).toEqual([])
  expect(client.sync.getTimeline('A').get().messages).toContainEqual(message)
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('controller resumes from the pre-ack cursor after a lost echo and replay converges to one Message', async () => {
  const client = controllerClient()
  await ready(client)
  const send = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1', body: 'optimistic' }))
    .find(e => e.type === 'send')!
  const message = { ...record(101), sender: 'me', client_message_id: 'c1', body: 'canonical' }
  await client.feed({ type: 'ack', respond_to: send, message })
  expect(client.sync.get().channels.A).toMatchObject({ cursor: 100, pending: [] })
  const timeline = client.sync.getTimeline('A')
  expect(timeline.get()).toMatchObject({ status: 'ready', messages: [record(100), message], pending: [] })
  const wait = (await client.feed({ type: 'socket_closed', code: 1006 })).find(e => e.type === 'wait')!
  await client.feed({ type: 'timer_elapsed', respond_to: wait })
  expect(await client.feed({ type: 'connection_ready' })).toContainEqual(
    expect.objectContaining({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribe', channel: 'A', after_seq: 100 }),
  )
  await client.feed({ type: 'message', kind: 'create', seq: (message).created_seq, channel: 'A', message })
  await client.feed({ type: 'message', kind: 'create', seq: (message).created_seq, channel: 'A', message })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 101 })
  expect(client.sync.get().channels.A).toMatchObject({ state: 'ready', cursor: 101, pending: [] })
  expect(timeline.get()).toMatchObject({ status: 'ready', messages: [record(100), message], pending: [] })
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('request timeout becomes unknown and same-key retry settles; late completion cannot resurrect it', async () => {
  const client = controllerClient({ requestTimeoutMs: 1000 })
  await ready(client)
  const first = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1', body: 'hello' })).find(e => e.type === 'send')!
  await vi.advanceTimersByTimeAsync(1000)
  expect(client.sync.get().channels.A.pending[0].state).toBe('unknown')
  const retry = (await client.feed({ type: 'user_retry', client_message_id: 'c1' })).find(e => e.type === 'send')!
  expect(retry).toMatchObject({ channel: first.channel, client_message_id: first.client_message_id, body: first.body })
  await client.feed({ type: 'ack', respond_to: retry, message: { ...record(101), sender: 'me', client_message_id: 'c1' } })
  expect(first.completed).toBe(false)
  await client.feed({ type: 'send_failed', respond_to: first, status: 413 })
  expect(first.completed).toBe(true)
  expect(client.sync.get().channels.A.pending).toEqual([])
  expect(client.sync.get().channels.A.messages.at(-1)?.created_seq).toBe(101)
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it.each([400, 403, 404, 409, 413, 415, 402, 408, 422, 499, 500])(
  'only C6 definite refusals prevent delegate resend after HTTP %s', async status => {
    const client = controllerClient()
    await ready(client)
    const t = client.sync.getTimeline('A')
    const send = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1' })).find(e => e.type === 'send')!
    await client.feed({ type: 'send_failed', respond_to: send, status })
    const retryable = ![400, 403, 404, 409, 413, 415].includes(status)
    expect(t.get().pending).toMatchObject([{ clientMessageId: 'c1', status: 'failed', retryable }])
    const effects = await client.feed({ type: 'user_retry', client_message_id: 'c1' })
    expect(effects.filter(e => e.type === 'send')).toHaveLength(retryable ? 1 : 0)
    if (retryable) expect(effects.find(e => e.type === 'send')?.client_message_id).toBe(send.client_message_id)
    await client.sync.close()
  },
)

it('controller clamp preserves refusals and same-key retries while fencing old send results', async () => {
  const client = controllerClient({ requestTimeoutMs: 1000 })
  await ready(client)
  const send = async (key: string) => (await client.feed({ type: 'user_send', channel: 'A', client_message_id: key }))
    .find(e => e.type === 'send')!
  const failed = await send('failed')
  await client.feed({ type: 'send_failed', respond_to: failed, status: 413 })
  const unknown = await send('unknown')
  await client.feed({ type: 'send_failed', respond_to: unknown, status: 'network' })
  const old = await send('old')
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  const effects = await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 60 })
  const latest = effects.find(e => e.type === 'fetch_history')!
  expect(effects).toContainEqual(expect.objectContaining({ type: 'unsubscribe', channel: 'A' }))
  expect(client.sync.get().channels.A.pending.map(p => [p.clientMessageId, p.state]))
    .toEqual([['failed', 'failed'], ['unknown', 'unknown'], ['old', 'unknown']])
  expect(await client.feed({ type: 'user_retry', client_message_id: 'failed' })).toEqual([])
  const retry = (await client.feed({ type: 'user_retry', client_message_id: 'unknown' })).find(e => e.type === 'send')!
  expect(retry.client_message_id).toBe(unknown.client_message_id)
  const valid = await send('new')
  await client.feed({ type: 'ack', respond_to: old, message: { ...record(101), sender: 'me', client_message_id: 'old' } })
  expect(client.sync.get().channels.A.messages).toEqual([])
  expect(client.sync.get().channels.A.pending.find(p => p.clientMessageId === 'new')?.state).toBe('sending')
  await client.feed({ type: 'ack', respond_to: valid, message: { ...record(61), sender: 'me', client_message_id: 'new' } })
  await client.feed({ type: 'send_failed', respond_to: retry, status: 409 })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(60)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: latest, messages: [record(60)], has_more: true })
  expect(client.sync.get().channels.A.pending.map(p => [p.clientMessageId, p.state]))
    .toEqual([['failed', 'failed'], ['unknown', 'failed'], ['old', 'unknown']])
  expect(client.sync.get().channels.A.messages.map(m => m.created_seq)).toEqual([60, 61])
  await client.sync.close()
})

it('controller send failure and timeout during re-bootstrap preserve newer send state', async () => {
  const client = controllerClient({ requestTimeoutMs: 1000 })
  await ready(client)
  const old = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1' })).find(e => e.type === 'send')!
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 60 })
  const retry = (await client.feed({ type: 'user_retry', client_message_id: 'c1' })).find(e => e.type === 'send')!
  await client.feed({ type: 'send_failed', respond_to: old, status: 403 })
  expect(client.sync.get().session).toBe('signed_in')
  expect(client.sync.get().channels.A.pending[0].state).toBe('sending')
  await vi.advanceTimersByTimeAsync(1000)
  expect(client.sync.get().channels.A.pending[0].state).toBe('unknown')
  const again = (await client.feed({ type: 'user_retry', client_message_id: 'c1' })).find(e => e.type === 'send')!
  await client.feed({ type: 'send_failed', respond_to: retry, status: 413 })
  expect(client.sync.get().channels.A.pending[0].state).toBe('sending')
  await client.feed({ type: 'send_failed', respond_to: again, status: 403 })
  expect(client.sync.get().channels.A.pending[0].state).toBe('failed')
  await client.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})

it('controller notifies only changed Channels and preserves unrelated timeline snapshots', async () => {
  const client = controllerClient()
  await ready(client)
  const history = (await client.feed({ type: 'watch', channel: 'B' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(1, 'B')]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: history, messages: [record(1, 'B')], has_more: false })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'B', caught_up_seq: 1 })
  const a = client.sync.getTimeline('A'), b = client.sync.getTimeline('B')
  const global = vi.fn(), changed = vi.fn(), unrelated = vi.fn()
  client.sync.subscribe(global)
  a.subscribe(changed)
  b.subscribe(unrelated)
  const before = client.sync.get(), snapshot = b.get()
  await client.feed({ type: 'message', kind: 'create', seq: (record(101)).created_seq, channel: 'A', message: record(101) })
  expect(client.sync.get().channels.B).toBe(before.channels.B)
  expect(b.get()).toBe(snapshot)
  expect(b.get().messages).toBe(snapshot.messages)
  expect(b.get().pending).toBe(snapshot.pending)
  expect(global).toHaveBeenCalledTimes(1)
  expect(changed).toHaveBeenCalledTimes(1)
  expect(unrelated).not.toHaveBeenCalled()
  const after = client.sync.get(), aSnapshot = a.get()
  await client.feed({ type: 'message', kind: 'create', seq: ({ ...record(101) }).created_seq, channel: 'A', message: { ...record(101) } })
  await client.feed({ type: 'watch', channel: 'A' })
  await client.feed({ type: 'user_retry', channel: 'A', client_message_id: 'absent' })
  await client.feed({ type: 'user_discard', channel: 'A', client_message_id: 'absent' })
  client.sockets[0].onReady()
  expect(client.sync.get()).toBe(after)
  expect(a.get()).toBe(aSnapshot)
  expect(global).toHaveBeenCalledTimes(1)
  expect(changed).toHaveBeenCalledTimes(1)
  expect(unrelated).not.toHaveBeenCalled()
  await client.sync.close()
  expect(unrelated).toHaveBeenCalledTimes(1)
  expect(b.get().messages).toEqual([])
})

it('controller incremental history merge preserves canonical records and pending identity', async () => {
  const client = controllerClient()
  await ready(client)
  await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'match', body: 'optimistic' })
  await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'keep', body: 'keep' })
  const keep = client.sync.get().channels.A.pending[1]
  const older = (await client.feed({ type: 'load_older', channel: 'A' })).find(e => e.type === 'fetch_history')!
  const canonical = { ...record(99), version: 200, sender: 'me', client_message_id: 'match', body: 'canonical' }
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(99), record(97), canonical, record(98)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: older, messages: [record(99), record(97), canonical, record(98)], has_more: false })
  expect(client.sync.get().channels.A.messages).toEqual([record(97), record(98), canonical, record(100)])
  expect(client.sync.get().channels.A.pending).toEqual([keep])
  expect(client.sync.get().channels.A.pending[0]).toBe(keep)
  expect(client.sync.get().channels.A.cursor).toBe(100)
  await client.feed({ type: 'message', kind: 'create', seq: (record(103)).created_seq, channel: 'A', message: record(103) })
  const grace = client.allEffects.at(-1)!
  await client.feed({ type: 'timer_elapsed', respond_to: grace })
  const fill = client.allEffects.at(-1)!
  await client.feed({ type: 'message', kind: 'create', seq: (record(101)).created_seq, channel: 'A', message: record(101) })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(103), record(102), record(101), record(103)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: fill,
    messages: [record(103), record(102), record(101), record(103)], has_more: false })
  expect(client.sync.get().channels.A.cursor).toBe(103)
  expect(client.sync.get().channels.A.messages.map(m => m.created_seq)).toEqual([97, 98, 99, 100, 101, 102, 103])
  expect(client.sync.get().channels.A.pending[0]).toBe(keep)
  await client.sync.close()
})

it('controller: a late 401 from a pre-clamp send in the same session means Sign in', async () => {
  const client = controllerClient()
  await ready(client)
  const old = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1' })).find(e => e.type === 'send')!
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 60 })
  await client.feed({ type: 'send_failed', respond_to: old, status: 401 })
  expect(client.sync.get().session).toBe('sign_in_required')
  await client.sync.close()
})

it('controller skips unchanged Channels during olderError bookkeeping and keeps unrelated extra state identical', async () => {
  const client = controllerClient()
  await ready(client)
  const bLatest = (await client.feed({ type: 'watch', channel: 'B' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(10, 'B')]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: bLatest, messages: [record(10, 'B')], has_more: true })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'B', caught_up_seq: 10 })
  const bOlder = (await client.feed({ type: 'load_older', channel: 'B' })).find(e => e.type === 'fetch_history')!
  await client.feed({ type: 'history_failed', respond_to: bOlder, status: 'network' })

  const cLatest = (await client.feed({ type: 'watch', channel: 'C' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(1, 'C')]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: cLatest, messages: [record(1, 'C')], has_more: false })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'C', caught_up_seq: 1 })

  const b = client.sync.getTimeline('B')
  const c = client.sync.getTimeline('C')
  b.setDraft('draft B')
  c.setDraft('draft C')
  const bChannel = client.sync.get().channels.B
  const cChannel = client.sync.get().channels.C
  const bSnapshot = b.get()
  const cSnapshot = c.get()
  expect(bSnapshot).toMatchObject({ olderError: true })
  expect(b.composer.get()).toMatchObject({ draft: 'draft B' })
  expect(cSnapshot).toMatchObject({ olderError: false })
  expect(c.composer.get()).toMatchObject({ draft: 'draft C' })

  let visits = 0
  for (const ch of [bChannel, cChannel]) {
    for (const key of ['older', 'hasOlder'] as const) {
      const value = ch[key]
      Object.defineProperty(ch, key, {
        configurable: true,
        enumerable: true,
        get() { visits++; return value },
      })
    }
  }

  let ownKeysCalls = 0
  let bReads = 0
  let cReads = 0
  const trackChannels = () => {
    const raw = client.sync.get().channels
    client.sync.get().channels = new Proxy(raw, {
      ownKeys(target) {
        ownKeysCalls++
        return Reflect.ownKeys(target)
      },
      get(target, prop, receiver) {
        if (prop === 'B') bReads++
        else if (prop === 'C') cReads++
        return Reflect.get(target, prop, receiver)
      },
    })
  }

  trackChannels()
  await client.feed({ type: 'message', kind: 'create', seq: (record(101)).created_seq, channel: 'A', message: record(101) })
  trackChannels()
  const send = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c1', body: 'hi' }))
    .find(e => e.type === 'send')!
  trackChannels()
  await client.feed({ type: 'ack', respond_to: send, message: { ...record(102), sender: 'me', client_message_id: 'c1', body: 'hi' } })
  trackChannels()
  const grace = (await client.feed({ type: 'message', kind: 'create', seq: (record(104)).created_seq, channel: 'A', message: record(104) })).find(e => e.type === 'wait')!
  trackChannels()
  await client.feed({ type: 'timer_elapsed', respond_to: grace })

  // A changed-view cache may copy the Channel map once per dispatch; bookkeeping never inspects unchanged Channel fields.
  expect(ownKeysCalls).toBeLessThanOrEqual(5)
  expect(bReads).toBe(ownKeysCalls)
  expect(cReads).toBe(ownKeysCalls)
  expect(visits).toBe(0)
  expect(client.sync.get().channels.B).toBe(bChannel)
  expect(client.sync.get().channels.C).toBe(cChannel)
  expect(b.get()).toBe(bSnapshot)
  expect(c.get()).toBe(cSnapshot)

  // When a 401 on Channel A empties state.channels, unrelated Channel B removed from previous.channels still clears olderError.
  const send2 = (await client.feed({ type: 'user_send', channel: 'A', client_message_id: 'c2', body: 'bye' }))
    .find(e => e.type === 'send')!
  await client.feed({ type: 'send_failed', respond_to: send2, status: 401 })
  expect(b.get()).toMatchObject({ olderError: false })
  expect(b.composer.get()).toMatchObject({ draft: 'draft B' })
  await client.sync.close()
})

it('controller clears olderError in the same dispatch when a non-stale before fetch fails while unwatched', async () => {
  const client = controllerClient()
  await ready(client)
  const bLatest = (await client.feed({ type: 'watch', channel: 'B' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(1, 'B')]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: bLatest, messages: [record(1, 'B')], has_more: false })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'B', caught_up_seq: 1 })

  const a = client.sync.getTimeline('A')
  const b = client.sync.getTimeline('B')
  const observed: { loadingOlder: boolean; olderError: boolean }[] = []
  const aListener = vi.fn(() => {
    const s = a.get()
    observed.push({ loadingOlder: s.loadingOlder, olderError: s.olderError })
  })
  const bListener = vi.fn()
  a.subscribe(aListener)
  b.subscribe(bListener)

  await client.feed({ type: 'unwatch', channel: 'A' })
  const older = (await client.feed({ type: 'load_older', channel: 'A' }))
    .find(e => e.type === 'fetch_history' && e.page === 'before')!
  expect(a.get()).toMatchObject({ loadingOlder: true, olderError: false })

  await client.feed({ type: 'history_failed', respond_to: older, status: 'network' })
  expect(a.get()).toMatchObject({ status: 'ready', hasOlder: true, loadingOlder: false, olderError: false })
  expect(aListener).toHaveBeenCalledTimes(3)
  expect(observed).toEqual([
    { loadingOlder: false, olderError: false },
    { loadingOlder: true, olderError: false },
    { loadingOlder: false, olderError: false },
  ])
  expect(bListener).not.toHaveBeenCalled()
  await client.sync.close()
})

it('controller clears olderError in the same dispatch when a non-stale before fetch fails after refresh sets hasOlder false', async () => {
  const client = controllerClient()
  await ready(client)
  const bLatest = (await client.feed({ type: 'watch', channel: 'B' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(1, 'B')]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: bLatest, messages: [record(1, 'B')], has_more: false })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'B', caught_up_seq: 1 })

  const a = client.sync.getTimeline('A')
  const b = client.sync.getTimeline('B')
  const observed: { hasOlder: boolean; loadingOlder: boolean; olderError: boolean }[] = []
  const aListener = vi.fn(() => {
    const s = a.get()
    observed.push({ hasOlder: s.hasOlder, loadingOlder: s.loadingOlder, olderError: s.olderError })
  })
  const bListener = vi.fn()
  a.subscribe(aListener)
  b.subscribe(bListener)

  const older = (await client.feed({ type: 'load_older', channel: 'A' }))
    .find(e => e.type === 'fetch_history' && e.page === 'before')!
  const latest = (await client.feed({ type: 'refresh', channel: 'A' }))
    .find(e => e.type === 'fetch_history' && e.page === 'latest')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: latest, messages: [record(100)], has_more: false })
  expect(a.get()).toMatchObject({ hasOlder: false, loadingOlder: true, olderError: false })

  await client.feed({ type: 'history_failed', respond_to: older, status: 'network' })
  expect(a.get()).toMatchObject({ status: 'ready', hasOlder: false, loadingOlder: false, olderError: false })
  expect(aListener).toHaveBeenCalledTimes(4)
  expect(observed).toEqual([
    { hasOlder: true, loadingOlder: true, olderError: false },
    { hasOlder: true, loadingOlder: true, olderError: false },
    { hasOlder: false, loadingOlder: true, olderError: false },
    { hasOlder: false, loadingOlder: false, olderError: false },
  ])
  expect(bListener).not.toHaveBeenCalled()
  await client.sync.close()
})
