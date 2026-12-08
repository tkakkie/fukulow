import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message, ReplyChainPage, Result } from './api'
import { createReplySync } from './reply-sync'
import { replyPage, topicClient } from './topic-test-helpers'
import { deferred, ok, reply, replyClient, root } from './reply-test-helpers'
import { moveEvent } from './protocol-test-helpers'
import { flush } from './sync-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('pages the root and siblings from root and descendant anchors without cursor or gap evidence', async () => {
  for (const anchor of [root(), reply(3, 'id2')]) {
    const c = replyClient(); await c.boot()
    await c.replies.open('A', anchor)
    const read = deferred<Result<ReplyChainPage>>()
    c.listReplyChain.mockReturnValueOnce(read.promise)
    const loading = c.replies.loadMore('A')
    await flush()
    c.event(reply(2)); c.event(reply(3, 'id2')); c.event(recordOther(4)); c.event(reply(5, 'unloaded-parent'))
    read.resolve(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(5, 'unloaded-parent'), reply(7)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(5, 'unloaded-parent'), reply(7)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(5, 'unloaded-parent'), reply(7)], has_more: true })))
    await loading
    expect(c.listReplyChain).toHaveBeenLastCalledWith('A', anchor.id, {as_of_seq: 3, history_generation: '00000000-0000-4000-8000-000000000515', after_seq: 3 })
    expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual([1, 2, 3, 5, 7])
    expect(c.sync.get().channels.A).toMatchObject({ cursor: 5, advancing: [], wait: undefined })
    expect(c.sync.get().channels.A.messages.map(m => m.created_seq)).toEqual([1, 2, 3, 4, 5])
    c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(9)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(9)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(9)], has_more: false })))
    await c.replies.loadMore('A')
    expect(c.listReplyChain).toHaveBeenLastCalledWith('A', anchor.id, {as_of_seq: 3, history_generation: '00000000-0000-4000-8000-000000000515', after_seq: 7 })
    await c.replies.loadMore('A'); expect(c.listReplyChain).toHaveBeenCalledTimes(3)
    expect(c.replies.get('A').hasMore).toBe(false)
    await c.sync.close()
  }
})
const recordOther = (seq: number): Message => ({ ...root(), created_seq: seq, version: seq, deleted: false, id: `other${seq}` })

it('reopening the same anchor during a chain restart leaves the snapshot and read alone', async () => {
  const c = replyClient()
  await c.boot()
  await c.replies.open('A', root())
  const read = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(read.promise)
  const refreshing = c.replies.moveTarget('A', root().id)!.refresh()
  await flush()
  try {
    const before = c.replies.get('A')
    expect(before).toMatchObject({ anchor: null, loading: true })
    const listener = vi.fn()
    c.replies.subscribe(listener)
    await c.replies.open('A', root())
    expect(listener).not.toHaveBeenCalled()
    expect(c.replies.get('A')).toBe(before)
    expect(c.listReplyChain).toHaveBeenCalledTimes(2)
  } finally {
    read.resolve({ ok: false, kind: 'network' })
    await refreshing
    await c.sync.close()
  }
})

it('seeks a different same-chain anchor in one page without skipping requested history or moving sync', async () => {
  const c = replyClient(); await c.boot()
  const queries: number[] = []
  c.listReplyChain.mockImplementation(async (_channel?: unknown, _anchor?: unknown, query?: { after_seq?: number }) => {
    const after = query?.after_seq ?? 0
    queries.push(after)
    return ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: (Array.from({ length: 50 }, (_, i) => after + i + 1 === 1 ? root() : reply(after + i + 1))).at(-1)?.created_seq ?? 0, observed_seq: (Array.from({ length: 50 }, (_, i) => after + i + 1 === 1 ? root() : reply(after + i + 1))).at(-1)?.created_seq ?? 0,  root_id: 'id1', has_more: after + 50 < 450,
      messages: Array.from({ length: 50 }, (_, i) => after + i + 1 === 1 ? root() : reply(after + i + 1)) }))
  })
  await c.replies.open('A', root())
  for (let seq = 2; seq <= 450; seq++) c.event(reply(seq))
  const before = c.sync.get().channels.A
  await c.replies.open('A', reply(350))
  expect(c.replies.get('A').anchor?.id).toBe('id350')
  expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 326))
  expect(queries).toEqual([0, 325])
  await c.replies.loadMore('A')
  expect(queries.at(-1)).toBe(375)
  expect(c.sync.get().channels.A).toMatchObject({ cursor: before.cursor, advancing: before.advancing, wait: before.wait })
  await c.sync.close()
})

it('live append during an initial page never skips unpaged siblings', async () => {
  const c = replyClient(); await c.boot()
  const read = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(read.promise)
  const opening = c.replies.open('A', root()); await flush()
  c.event(reply(2)); c.event(recordOther(3)); c.event(reply(4, 'unloaded-parent'))
  read.resolve(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([root(), reply(2)]).at(-1)?.created_seq ?? 0, observed_seq: ([root(), reply(2)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [root(), reply(2)], has_more: true }))); await opening
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(4, 'id2')]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(4, 'id2')]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(4, 'id2')], has_more: false })))
  await c.replies.loadMore('A')
  expect(c.listReplyChain).toHaveBeenLastCalledWith('A', 'id1', {as_of_seq: 2, history_generation: '00000000-0000-4000-8000-000000000515', after_seq: 2 })
  expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual([1, 2, 4])
  await c.sync.close()
})

it('ACK page and echo overlap settle only matching own sends and keep canonical copies', async () => {
  const c = replyClient(); await c.boot()
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([root()]).at(-1)?.created_seq ?? 0, observed_seq: ([root()]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [root()], has_more: true })))
  await c.replies.open('A', root())
  const send = deferred<Result<Message>>()
  c.sendMessage.mockReturnValueOnce(send.promise)
  const sending = c.replies.send('A', 'local'); await flush()
  const canonical = { ...reply(2), sender: 'me', client_message_id: 'send1', body: 'canonical' }
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([canonical]).at(-1)?.created_seq ?? 0, observed_seq: ([canonical]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [canonical], has_more: true })))
  await c.replies.loadMore('A')
  expect(c.sync.get().channels.A.pending).toEqual([])
  expect(c.sync.get().channels.A.cursor).toBe(1)
  expect(c.sync.get().channels.A.messages).toEqual([root()])
  c.event(canonical); send.resolve(ok(canonical)); await sending
  expect(c.replies.get('A').messages.filter(m => m.id === canonical.id)).toEqual([canonical])
  expect(c.replies.get('A').pending).toEqual([])
  await c.sync.close()
})

it('same-Channel non-chain records cannot settle a pending Reply', async () => {
  const c = replyClient(); await c.boot(); await c.replies.open('A', root())
  c.sendMessage.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.replies.send('A', 'hello')
  const settle = vi.spyOn(c.source, 'settleProjection')
  const unrelated = { ...recordOther(5), sender: 'me', client_message_id: 'send1' }
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(4), unrelated]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(4), unrelated]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(4), unrelated], has_more: true })))
  await c.replies.loadMore('A')
  expect(c.sync.get().channels.A.pending).toMatchObject([{ clientMessageId: 'send1', state: 'unknown' }])
  expect(c.replies.get('A').pending).toHaveLength(1)
  expect(settle).toHaveBeenLastCalledWith('A', [reply(4)], 5)
  expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual([1, 3, 4])
  await c.sync.close()
})

it('foreign and non-chain high-seq records cannot skip real chain Messages in continuation', async () => {
  for (const unrelated of [{ ...reply(999), channel_id: 'B' }, recordOther(999),
    { ...reply(999), reply_root_id: 'another-root' }]) {
    const c = replyClient(); await c.boot(); await c.replies.open('A', root())
    c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(4), unrelated]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(4), unrelated]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(4), unrelated], has_more: true })))
    await c.replies.loadMore('A')
    c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(5)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(5)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(5)], has_more: false })))
    await c.replies.loadMore('A')
    expect(c.listReplyChain).toHaveBeenLastCalledWith('A', 'id1', {as_of_seq: 3, history_generation: '00000000-0000-4000-8000-000000000515', after_seq: 4 })
    expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual([1, 3, 4, 5])
    expect(c.replies.get('A').hasMore).toBe(false)
    await c.sync.close()
  }
})

it('chain pages without filtered forward progress stop continuation even with has_more', async () => {
  for (const messages of [[], [recordOther(999)], [{ ...reply(999), channel_id: 'B' }], [reply(3)]]) {
    const c = replyClient(); await c.boot(); await c.replies.open('A', root())
    c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: (messages).at(-1)?.created_seq ?? 0, observed_seq: (messages).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages, has_more: true })))
    await c.replies.loadMore('A')
    expect(c.replies.get('A')).toMatchObject({ loading: false, hasMore: false, messages: [root(), reply(3)] })
    await c.replies.loadMore('A')
    expect(c.listReplyChain).toHaveBeenCalledTimes(2)
    await c.sync.close()
  }
})

it('retry preserves client id body and reply target after timeout from another anchor of the same chain', async () => {
  const c = replyClient(10); await c.boot(); await c.replies.open('A', reply(3, 'id2', 'T'))
  const send = deferred<Result<Message>>()
  c.sendMessage.mockReturnValueOnce(send.promise)
  const sending = c.replies.send('A', 'hello')
  await vi.advanceTimersByTimeAsync(10); await sending
  expect(c.replies.get('A').pending[0]).toMatchObject({ state: 'unknown', reply_to: 'id3' })
  await c.replies.open('A', root('T')); await c.replies.retry('A', 'send1')
  expect(c.sendMessage.mock.calls.map(call => call[1])).toEqual([
    { history_generation: '00000000-0000-4000-8000-000000000515', client_message_id: 'send1', body: 'hello', reply_to: 'id3' },
    { history_generation: '00000000-0000-4000-8000-000000000515', client_message_id: 'send1', body: 'hello', reply_to: 'id3' },
  ])
  send.resolve({ ok: false, kind: 'network' }); await flush()
  expect(c.sync.get().channels.A.pending).toEqual([])
  expect(await c.replies.send('A', 'hello', 'optimistic-id')).toBe(false)
  expect(await c.replies.send('A', '\0')).toBe(false)
  await c.sync.close()
})

it('a Topic Message opens through the same controller and sends without Topic intent', async () => {
  const c = topicClient(); await c.boot(); await c.topics.loadTopic('A', 'T')
  const anchor = c.topics.get('A').topic('T').messages[0]
  const listReplyChain = vi.fn(async () => ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([anchor]).at(-1)?.created_seq ?? 0, observed_seq: ([anchor]).at(-1)?.created_seq ?? 0,  root_id: anchor.id, messages: [anchor], has_more: false })))
  const composed = createReplySync({ selfId: 'me', repliesApi: { listReplyChain } }, c.sync)
  await composed.replies.open('A', anchor)
  expect(composed.replies.get('A').topicId).toBe('T')
  await composed.replies.send('A', 'hello')
  expect(c.sendMessage).toHaveBeenLastCalledWith('A', expect.objectContaining({ reply_to: anchor.id, body: 'hello' }))
  expect(c.sendMessage.mock.calls.at(-1)![1]).not.toHaveProperty('topic_name')
  await composed.sync.close()
  expect(c.topics.get('A').lines).toEqual([])
})

it('current chain authorization 403 and 404 cause Channel-only C9 and refuse sends retries and automatic reads', async () => {
  for (const [status, error] of [[403, undefined], [404, undefined], [404, 'channel not found']] as const) {
    const c = replyClient(); await c.boot(); await c.sync.watch('B')
    await c.replies.open('A', root())
    c.sendMessage.mockResolvedValueOnce({ ok: false, kind: 'network' })
    await c.replies.send('A', 'unknown outcome')
    c.listReplyChain.mockResolvedValueOnce({ ok: false, kind: 'http', status, error })
    await c.replies.loadMore('A')
    expect(c.sync.get().channels.A.state).toBe('unavailable')
    expect(c.sync.get().channels.B.state).not.toBe('unavailable')
    const calls = c.listReplyChain.mock.calls.length
    await c.replies.loadMore('A'); await c.replies.open('A', root()); await c.replies.retry('A', 'send1')
    expect(await c.replies.send('A', 'hello')).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(c.listReplyChain).toHaveBeenCalledTimes(calls)
    expect(c.sendMessage).toHaveBeenCalledTimes(1)
    expect(c.sync.get().channels.A.pending[0].state).toBe('failed')
    await c.sync.watch('A'); await c.replies.open('A', root())
    expect(c.replies.get('A').messages.length).toBeGreaterThan(0)
    await c.sync.close()
  }
})

it('reply_chain_not_found fails only the chain and leaves the Channel ready for explicit retry', async () => {
  const c = replyClient(); await c.boot()
  c.listReplyChain.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'reply_chain_not_found' })
  await c.replies.open('A', root())
  expect(c.sync.get().channels.A.state).toBe('ready')
  expect(c.replies.get('A')).toMatchObject({ rootId: 'id1', error: true, loading: false, unavailable: false })
  await c.replies.loadMore('A')
  expect(c.listReplyChain).toHaveBeenCalledTimes(2)
  expect(c.replies.get('A')).toMatchObject({ error: false, messages: [root(), reply(3)] })
  await c.sync.close()
})

it('new records skip rescanning retained Channel Messages and preserve unaffected chain snapshots', async () => {
  const c = replyClient(); await c.boot(); await c.sync.watch('B')
  const unrelated = { ...recordOther(2), get reply_root_id() { return null } }
  const membership = vi.spyOn(unrelated, 'reply_root_id', 'get')
  c.event(unrelated)
  await c.replies.open('A', root())
  const messages = c.sync.get().channels.A.messages, snapshot = c.replies.get('A')
  const listener = vi.fn(), release = c.replies.subscribe(listener)
  membership.mockClear()
  c.event({ ...reply(2), channel_id: 'B' })
  c.sendMessage.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.sync.getTimeline('A').send('outside the chain')
  expect(c.sync.get().channels.A.messages).toBe(messages)
  expect(membership).not.toHaveBeenCalled()
  expect(c.replies.get('A')).toBe(snapshot)
  expect(listener).not.toHaveBeenCalled()
  c.event(recordOther(3))
  expect(membership).not.toHaveBeenCalled()
  expect(c.replies.get('A')).toBe(snapshot)
  expect(listener).not.toHaveBeenCalled()
  c.event(reply(4))
  expect(c.replies.get('A')).not.toBe(snapshot)
  expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual([1, 3, 4])
  release(); await c.sync.close()
})

it('wrong root_id pages fail without merging settling sends or changing continuation', async () => {
  const c = replyClient(); await c.boot(); await c.replies.open('A', root())
  const settle = vi.spyOn(c.source, 'settleHistory')
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(9)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(9)]).at(-1)?.created_seq ?? 0,  root_id: 'another-root', messages: [reply(9)], has_more: false })))
  await c.replies.loadMore('A')
  expect(c.replies.get('A')).toMatchObject({ error: true, loading: false, hasMore: true, messages: [root(), reply(3)] })
  expect(settle).not.toHaveBeenCalled()
  await c.replies.loadMore('A')
  expect(c.listReplyChain).toHaveBeenLastCalledWith('A', 'id1', {as_of_seq: 3, history_generation: '00000000-0000-4000-8000-000000000515', after_seq: 3 })
  await c.sync.close()
})

it('unwatch discards the chain across rewatch without reopening it', async () => {
  const c = replyClient(); await c.boot(); await c.replies.open('A', root())
  await c.sync.unwatch('A'); await c.sync.watch('A')
  expect(c.replies.get('A')).toMatchObject({ rootId: null, anchor: null, messages: [], hasMore: false })
  await c.replies.loadMore('A')
  expect(c.listReplyChain).toHaveBeenCalledTimes(1)
  await c.sync.close()
})

it('panel retry rejects unknown sends outside the open chain while sync can retry them', async () => {
  for (const intent of [undefined, { reply_to: 'another-root' }]) {
    const c = replyClient(); await c.boot(); await c.replies.open('A', root())
    c.sendMessage.mockResolvedValue({ ok: false, kind: 'network' })
    await c.sync.getTimeline('A').send('outside the chain', intent)
    expect(c.sync.get().channels.A.pending[0].state).toBe('unknown')
    await c.replies.retry('A', 'send1')
    expect(c.sendMessage).toHaveBeenCalledTimes(1)
    expect(c.replies.get('A').pending).toEqual([])
    await c.sync.getTimeline('A').retry('send1')
    expect(c.sendMessage).toHaveBeenCalledTimes(2)
    await c.sync.close()
  }
})

it('Reply controller replacement clears chains before sync teardown and cancels outstanding reads', async () => {
  const c = replyClient(); await c.boot()
  const read = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(read.promise)
  const opening = c.replies.open('A', root()); await flush()
  c.replies.replaceSession()
  expect(c.sync.get().channels.A).toMatchObject({ watched: true, state: 'ready' })
  expect(c.sync.get().running).toBe(true)
  expect(c.replies.get('A')).toMatchObject({ rootId: null, anchor: null, messages: [], loading: false })
  await opening
  read.resolve(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(9)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(9)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(9)], has_more: false }))); await flush()
  expect(c.replies.get('A').messages).toEqual([])
  await c.sync.close()
})

it('explicit retry of the same chain fences a timed-out page while the new read is pending', async () => {
  await assertExpiredReadIsFenced(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(99)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(99)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(99)], has_more: false })))
})

it('explicit retry of the same chain fences a timed-out 404 while the new read is pending', async () => {
  await assertExpiredReadIsFenced({ ok: false, kind: 'http', status: 404 })
})

async function assertExpiredReadIsFenced(response: Result<ReplyChainPage>) {
  const c = replyClient(10); await c.boot()
  const old = deferred<Result<ReplyChainPage>>(), fresh = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  const opening = c.replies.open('A', root()); await vi.advanceTimersByTimeAsync(10); await opening
  expect(c.replies.get('A')).toMatchObject({ error: true, loading: false })
  const retrying = c.replies.loadMore('A'); await flush()
  const waiting = c.replies.get('A'), settle = vi.spyOn(c.source, 'settleHistory')
  old.resolve(response); await flush()
  expect(c.replies.get('A')).toBe(waiting)
  expect(c.replies.get('A')).toMatchObject({ loading: true, error: false, hasMore: true, messages: [root()] })
  expect(settle).not.toHaveBeenCalled()
  expect(c.sync.get().channels.A.state).toBe('ready')
  fresh.resolve(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([root(), reply(2)]).at(-1)?.created_seq ?? 0, observed_seq: ([root(), reply(2)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [root(), reply(2)], has_more: false }))); await retrying
  expect(c.replies.get('A')).toMatchObject({ loading: false, error: false, messages: [root(), reply(2)] })
  await c.sync.close()
}

it('organization_unavailable is C10 and never C9 even when the C10 handler is delayed', async () => {
  const c = replyClient(); await c.boot()
  const unavailable = vi.spyOn(c.source, 'unavailable').mockImplementation(async () => {})
  c.listReplyChain.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
  await c.replies.open('A', root())
  expect(unavailable).toHaveBeenCalledTimes(1)
  expect(c.sync.get().channels.A.state).toBe('ready')
  unavailable.mockRestore(); await c.sync.unavailable()
  expect(c.sync.get().organization).toBe('unavailable')
  expect(await c.replies.send('A', 'hello')).toBe(false)
  await c.sync.close()
})

it('superseded reads cannot apply pages or late C9 denials to another chain', async () => {
  for (const response of [ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(9)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(9)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(9)], has_more: false })),
    { ok: false, kind: 'http', status: 403 } as const]) {
    const c = replyClient(); await c.boot()
    const old = deferred<Result<ReplyChainPage>>()
    c.listReplyChain.mockReturnValueOnce(old.promise)
    const first = c.replies.open('A', root()); await flush()
    const anchor = recordOther(10)
    c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([anchor]).at(-1)?.created_seq ?? 0, observed_seq: ([anchor]).at(-1)?.created_seq ?? 0,  root_id: anchor.id, messages: [anchor], has_more: false })))
    await c.replies.open('A', anchor)
    old.resolve(response); await first
    expect(c.replies.get('A').anchor?.id).toBe(anchor.id)
    expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual([10])
    expect(c.sync.get().channels.A.state).toBe('ready')
    await c.sync.close()
  }
})

it('session replacement fences pages settlement C9 C10 and late 401 before sync resets', async () => {
  for (const response of [ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(2)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(2)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(2)], has_more: false })),
    { ok: false, kind: 'http', status: 403 } as const,
    { ok: false, kind: 'http', status: 404, error: 'organization_unavailable' } as const,
    { ok: false, kind: 'http', status: 401 } as const]) {
    const c = replyClient(); await c.boot()
    const read = deferred<Result<ReplyChainPage>>()
    c.listReplyChain.mockReturnValueOnce(read.promise)
    const opening = c.replies.open('A', root()); await flush()
    await c.sync.replaceSession('new-self')
    const settle = vi.spyOn(c.source, 'settleHistory')
    read.resolve(response); await opening; await flush()
    expect(c.replies.get('A').messages).toEqual([])
    expect(c.sync.get()).toMatchObject({ running: true, organization: 'available', selfId: 'new-self' })
    expect(c.onSessionEnded).not.toHaveBeenCalled(); expect(settle).not.toHaveBeenCalled()
    await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
  }
})

it('same-session late 401 after a timed-out chain read still ends the session', async () => {
  const c = replyClient(10); await c.boot()
  const read = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(read.promise)
  const opening = c.replies.open('A', root()); await vi.advanceTimersByTimeAsync(10); await opening
  expect(c.replies.get('A')).toMatchObject({ error: true, loading: false })
  await c.replies.loadMore('A')
  read.resolve({ ok: false, kind: 'http', status: 401 }); await flush()
  expect(c.onSessionEnded).toHaveBeenCalledTimes(1)
  expect(c.sync.get().running).toBe(false)
  await c.sync.close()
})

it('clamp clears the chain and fences old pages while pending Reply intent survives', async () => {
  const c = replyClient(); await c.boot(); await c.replies.open('A', root())
  c.sendMessage.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.replies.send('A', 'hello')
  const read = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(read.promise)
  const loading = c.replies.loadMore('A'); await flush()
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(1000)
  c.handlers.at(-1)!.onReady()
  c.handlers.at(-1)!.onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 0 }); await flush()
  read.resolve(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(9)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(9)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(9)], has_more: false }))); await loading
  expect(c.replies.get('A').messages).toEqual([])
  expect(c.sync.get().channels.A.pending[0]).toMatchObject({ state: 'unknown', reply_to: 'id1' })
  expect(c.sendMessage).toHaveBeenCalledTimes(1)
  await c.sync.close()
})

it('Reply pages do not settle another sender or Channel and definite refusals never retry', async () => {
  const c = replyClient(); await c.boot()
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([root()]).at(-1)?.created_seq ?? 0, observed_seq: ([root()]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [root()], has_more: true })))
  await c.replies.open('A', root())
  c.sendMessage.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.replies.send('A', 'hello')
  const canonical = { ...reply(2), sender: 'me', client_message_id: 'send1' }
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([
    { ...canonical, sender: 'someone-else' }, { ...canonical, channel_id: 'B', created_seq: 4, version: 4, deleted: false, id: 'foreign' },
  ]).at(-1)?.created_seq ?? 0, observed_seq: ([
    { ...canonical, sender: 'someone-else' }, { ...canonical, channel_id: 'B', created_seq: 4, version: 4, deleted: false, id: 'foreign' },
  ]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [
    { ...canonical, sender: 'someone-else' }, { ...canonical, channel_id: 'B', created_seq: 4, version: 4, deleted: false, id: 'foreign' },
  ], has_more: true })))
  await c.replies.loadMore('A')
  expect(c.sync.get().channels.A.pending[0].state).toBe('unknown')
  expect(c.replies.get('A').messages.some(m => m.id === 'foreign')).toBe(false)
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([{ ...canonical, created_seq: 5, version: 5, deleted: false, id: 'id5' }]).at(-1)?.created_seq ?? 0, observed_seq: ([{ ...canonical, created_seq: 5, version: 5, deleted: false, id: 'id5' }]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [{ ...canonical, created_seq: 5, version: 5, deleted: false, id: 'id5' }], has_more: false })))
  await c.replies.loadMore('A')
  expect(c.sync.get().channels.A.pending).toEqual([])
  await c.sync.close()
  for (const status of [400, 403, 404, 409, 413, 415]) {
    const denied = replyClient(); await denied.boot(); await denied.replies.open('A', root())
    denied.sendMessage.mockResolvedValueOnce({ ok: false, kind: 'http', status })
    await denied.replies.send('A', 'hello'); await denied.replies.retry('A', 'send1')
    expect(denied.sendMessage).toHaveBeenCalledTimes(1)
    expect(denied.replies.get('A').pending[0].state).toBe('failed')
    await denied.sync.close()
  }
})

it('timed-out or unwatched reads cannot restore pages or cause late C9 after a fresh selection', async () => {
  for (const invalidate of ['timeout', 'unwatch', 'dismiss']) {
    for (const response of [ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([reply(99)]).at(-1)?.created_seq ?? 0, observed_seq: ([reply(99)]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [reply(99)], has_more: false })),
      { ok: false, kind: 'http', status: 404 } as const]) {
      const c = replyClient(10); await c.boot()
      const read = deferred<Result<ReplyChainPage>>()
      c.listReplyChain.mockReturnValueOnce(read.promise)
      const opening = c.replies.open('A', root()); await flush()
      if (invalidate === 'timeout') await vi.advanceTimersByTimeAsync(10)
      else if (invalidate === 'unwatch') { await c.sync.unwatch('A'); await c.sync.watch('A') }
      else c.replies.dismiss('A')
      if (invalidate === 'timeout') await c.replies.loadMore('A')
      else await c.replies.open('A', root())
      read.resolve(response); await opening
      expect(c.replies.get('A').messages.map(m => m.created_seq)).toEqual([1, 3])
      expect(c.sync.get().channels.A.state).not.toBe('unavailable')
      await c.sync.close()
    }
  }
})

it('same-session C10 after a timed-out read terminates only its Organization', async () => {
  const c = replyClient(10), other = replyClient(); await c.boot(); await other.boot()
  const read = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(read.promise)
  const opening = c.replies.open('A', root()); await vi.advanceTimersByTimeAsync(10); await opening
  read.resolve({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' }); await flush()
  expect(c.sync.get()).toMatchObject({ organization: 'unavailable', running: false })
  await other.replies.open('A', root()); expect(await other.replies.send('A', 'hello')).toBe(true)
  expect(other.sync.get()).toMatchObject({ organization: 'available', running: true })
  await c.sync.close(); await other.sync.close()
})

it('identifies a live Reply by reply_root_id when its parent is outside all loaded windows', async () => {
  const c = replyClient()
  c.listMessages.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([{ ...root(), created_seq: 10, version: 10, deleted: false, id: 'id10' }]).at(-1)?.created_seq ?? 0, observed_seq: ([{ ...root(), created_seq: 10, version: 10, deleted: false, id: 'id10' }]).at(-1)?.created_seq ?? 0,  messages: [{ ...root(), created_seq: 10, version: 10, deleted: false, id: 'id10' }], has_more: true }))
  await c.sync.start(); c.handlers[0].onReady(); await c.sync.watch('A')
  c.handlers[0].onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([root()]).at(-1)?.created_seq ?? 0, observed_seq: ([root()]).at(-1)?.created_seq ?? 0,  root_id: 'id1', messages: [root()], has_more: false })))
  await c.replies.open('A', root())
  c.event(reply(11, 'id2'))
  expect(c.replies.get('A').messages.map(m => m.id)).toEqual(['id1', 'id11'])
  expect(c.sync.get().channels.A.messages.map(m => m.id)).toEqual(['id10', 'id11'])
  expect(c.sync.get().channels.A.cursor).toBe(11)
  await c.sync.close()
})

it('invalidates a chain opened from a pre-Move anchor until a covering page arrives', async () => {
  const c = replyClient(); await c.boot()
  const staleAnchor = root('source')
  const moved = { ...staleAnchor, topic_id: 'destination', version: 5 }
  c.listMessages.mockResolvedValueOnce(ok({
    history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 5, observed_seq: 5, messages: [moved], has_more: false,
  }))
  c.handlers[0].onEvent(moveEvent(5, staleAnchor.id))
  await flush()
  expect(c.sync.get().channels.A.moveSeq).toBe(5)

  const read = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(read.promise)
  const opening = c.replies.open('A', staleAnchor)
  await flush()

  expect(c.replies.get('A')).toMatchObject({
    anchor: null,
    anchorId: staleAnchor.id,
    rootId: staleAnchor.id,
    topicId: null,
    moveInvalidated: true,
    chainVersion: undefined,
    messages: [],
  })

  read.resolve(ok(replyPage({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 5,
    observed_seq: 5,
    root_id: staleAnchor.id,
    messages: [moved],
    has_more: false,
  })))
  await opening
  expect(c.replies.get('A')).toMatchObject({
    anchor: moved,
    topicId: 'destination',
    moveInvalidated: false,
    chainVersion: 5,
    messages: [moved],
  })
  await c.sync.close()
})

it('A9 revoke clears Reply snapshots, blocks opening or paging chains and fences pending chain reads', async () => {
  const c = replyClient(); await c.boot()
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({
    history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, root_id: 'id1', messages: [root(), reply(2)], has_more: true,
  })))
  await c.replies.open('A', root())
  expect(c.replies.get('A').messages.map(m => m.id)).toEqual(['id1', 'id2'])

  const pendingPage = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(pendingPage.promise)
  const paging = c.replies.loadMore('A')
  await flush()

  c.sync.channelAccess.revoke('A')
  expect(c.replies.get('A')).toMatchObject({ anchor: null, rootId: null, messages: [], hasMore: false })

  // Pending pre-revoke page and new open/paging attempts must not publish or fetch.
  pendingPage.resolve(ok(replyPage({
    history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, root_id: 'id1', messages: [reply(3)], has_more: false,
  })))
  await paging
  expect(c.replies.get('A').messages).toEqual([])

  const callsBefore = c.listReplyChain.mock.calls.length
  await c.replies.open('A', root())
  await c.replies.loadMore('A')
  expect(c.listReplyChain).toHaveBeenCalledTimes(callsBefore)
  expect(c.replies.get('A').messages).toEqual([])
  await c.sync.close()
})

it('re-grant after A9 revoke discards a late pre-revoke Reply chain response', async () => {
  const c = replyClient(); await c.boot()
  const preRevoke = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(preRevoke.promise)
  const oldOpen = c.replies.open('A', root())
  await flush()

  c.sync.channelAccess.revoke('A')
  c.listMessages.mockResolvedValueOnce(ok({
    history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 10, observed_seq: 10, messages: [root()], has_more: false,
  }))
  c.sync.channelAccess.grant('A')
  await flush()

  const freshReply = { ...reply(10), body: 'post-regrant' }
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({
    history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 10, observed_seq: 10, root_id: 'id1', messages: [root(), freshReply], has_more: false,
  })))
  await c.replies.open('A', root())
  expect(c.replies.get('A').messages.map(m => m.id)).toEqual(['id1', 'id10'])

  preRevoke.resolve(ok(replyPage({
    history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, root_id: 'id1', messages: [root(), reply(2)], has_more: false,
  })))
  await oldOpen
  expect(c.replies.get('A').messages.map(m => m.id)).toEqual(['id1', 'id10'])
  await c.sync.close()
})

it('A9 revoke before the next microtask cancels a queued Reply chain transport call', async () => {
  const c = replyClient(); await c.boot()
  const callsBefore = c.listReplyChain.mock.calls.length

  const opening = c.replies.open('A', root())
  c.sync.channelAccess.revoke('A')
  await opening
  await flush()

  expect(c.listReplyChain).toHaveBeenCalledTimes(callsBefore)
  expect(c.replies.get('A').messages).toEqual([])
  await c.sync.close()
})

it('a canceled Reply Latest read settles a send without installing its page', async () => {
  const c = replyClient()
  await c.boot()
  const generation = root().history_generation
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({
    history_generation: generation, as_of_seq: 5, observed_seq: 5, root_id: 'id1', messages: [root()], has_more: true,
  })))
  await c.replies.open('A', root())
  c.sendMessage.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.replies.send('A', 'unknown reply')
  const page = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(page.promise)
  let current = true
  const latest = c.replies.loadLatest('A', () => current)
  await flush()
  current = false
  const own = { ...reply(2), sender: 'me', client_message_id: 'send1', body: 'unknown reply' }
  page.resolve(ok(replyPage({
    history_generation: generation, as_of_seq: 5, observed_seq: 5, root_id: 'id1', messages: [own], has_more: false,
  })))
  await latest
  expect(c.sync.get().channels.A.pending).toHaveLength(0)
  expect(c.replies.get('A')).toMatchObject({ messages: [root()], hasMore: true, loading: false })
  await c.sync.close()
})

it('accepts an in-flight same-version Reply page, then keeps only a body-free deleted root', async () => {
  const c = replyClient(); await c.boot()
  try {
    const pending = deferred<Awaited<ReturnType<typeof c.listReplyChain>>>()
    c.listReplyChain.mockReturnValueOnce(pending.promise)
    const opening = c.replies.open('A', root())
    await flush()
    const edited = { ...reply(3), version: 4, body: 'edited reply', edited_at: '2026-01-02T00:00:00Z' }
    c.handlers[0].onEvent({ type: 'message', kind: 'edit', seq: 4, message: edited })
    expect(c.replies.get('A').messages).toEqual([root()])
    expect(c.sync.get().channels.A.messages).toEqual([root()])
    pending.resolve(ok(replyPage({ history_generation: edited.history_generation, as_of_seq: 4, observed_seq: 4,
      root_id: root().id, messages: [root(), edited], has_more: true })))
    await opening
    expect(c.replies.get('A').messages).toEqual([root(), edited])

    const stale = deferred<Awaited<ReturnType<typeof c.listReplyChain>>>()
    const covering = deferred<Awaited<ReturnType<typeof c.listReplyChain>>>()
    c.listReplyChain.mockReturnValueOnce(stale.promise).mockReturnValueOnce(covering.promise)
    const paging = c.replies.loadMore('A')
    await flush()
    const tombstone = { ...root(), version: 5, deleted: true }
    c.handlers[0].onEvent({ type: 'message', kind: 'delete', seq: 5, message: tombstone })
    c.handlers[0].onEvent({ type: 'message', kind: 'delete', seq: 6, message: { ...edited, version: 6, deleted: true } })
    const [only] = c.replies.get('A').messages
    expect(c.replies.get('A').messages).toHaveLength(1)
    expect(only).toMatchObject({ id: root().id, version: 5, deleted: true })
    expect(only).not.toHaveProperty('body')
    expect(only).not.toHaveProperty('mentions')
    expect(c.sync.getTimeline('A').get().messages).toEqual([])

    stale.resolve(ok(replyPage({ history_generation: edited.history_generation, as_of_seq: 4, observed_seq: 4,
      root_id: root().id, messages: [edited], has_more: false })))
    await flush()
    expect(c.replies.get('A').messages).toEqual([only])
    covering.resolve(ok(replyPage({ history_generation: edited.history_generation, as_of_seq: 6, observed_seq: 6,
      root_id: root().id, messages: [only], has_more: false })))
    await paging
    expect(c.replies.get('A').messages).toEqual([only])
  } finally { await c.sync.close() }
})

it('treats an unheld Wasm known-deleted descendant ID as deleted in sendTarget and recovers to the newest live Reply', async () => {
  const c = replyClient(); await c.boot()
  try {
    // Deliver an unheld Delete event for id3: Wasm stores version evidence (deleted=true),
    // but id3 is NOT inserted into sync.get().channels.A.messages.
    const deletedDesc = { ...reply(3), version: 4, deleted: true, body: undefined, mentions: undefined }
    c.handlers[0].onEvent({ type: 'message', kind: 'delete', seq: 4, message: deletedDesc })
    expect(c.sync.get().channels.A.messages.some(m => m.id === 'id3')).toBe(false)

    const gen = root().history_generation
    const liveReply = { ...reply(2), body: 'live r2' }
    c.listReplyChain
      .mockResolvedValueOnce(ok(replyPage({
        history_generation: gen, as_of_seq: 4, observed_seq: 4,
        root_id: root().id, messages: [root()], has_more: true,
      })))
      .mockResolvedValueOnce(ok(replyPage({
        history_generation: gen, as_of_seq: 4, observed_seq: 4,
        root_id: root().id, messages: [liveReply], has_more: false,
      })))

    await c.replies.open('A', root())
    // Cold URL requests deleted descendant id3 while page 2 is still unloaded (hasMore: true).
    const beforeRecovery = c.replies.sendTarget('A', 'id3')
    expect(beforeRecovery.sendTargetId).toBeNull()

    await flush()
    await flush()
    expect(c.replies.sendTarget('A', 'id3')).toEqual({ sendTargetId: 'id2', noLiveReplyReason: null })
  } finally { await c.sync.close() }
})

it('bounds automatic recovery restarts when every continuation expires while fresh first pages succeed', async () => {
  const c = replyClient(); await c.boot()
  try {
    const gen = root().history_generation
    const deletedRoot = { ...root(), version: 2, deleted: true, body: undefined, mentions: undefined }
    let calls = 0
    let alwaysExpire = true
    c.listReplyChain.mockImplementation(async (...args: unknown[]) => {
      const query = args[2] as { as_of_seq?: number } | undefined
      calls++
      if (calls > 20) return { ok: false, kind: 'network' }
      if (query?.as_of_seq !== undefined && alwaysExpire) {
        return { ok: false, kind: 'http', status: 409, error: 'snapshot_expired' }
      }
      if (query?.as_of_seq !== undefined) {
        return ok(replyPage({
          history_generation: gen, as_of_seq: 5, observed_seq: 5,
          root_id: deletedRoot.id, messages: [{ ...reply(3), body: 'recovered live' }], has_more: false,
        }))
      }
      return ok(replyPage({
        history_generation: gen, as_of_seq: 5, observed_seq: 5,
        root_id: deletedRoot.id, messages: [deletedRoot], has_more: true,
      }))
    })

    await c.replies.open('A', deletedRoot)
    for (let i = 0; i < 10; i++) await flush()

    // Must stop at a small bounded restart count and surface the existing manual retry error
    expect(calls).toBeLessThanOrEqual(8)
    expect(c.replies.get('A').error).toBe(true)

    // Manual retry recovers once continuations stop expiring
    alwaysExpire = false
    await c.replies.loadMore('A')
    await flush()
    expect(c.replies.get('A').error).toBe(false)
    expect(c.replies.sendTarget('A', deletedRoot.id)).toEqual({ sendTargetId: 'id3', noLiveReplyReason: null })
  } finally { await c.sync.close() }
})

it('cancels an armed read deadline when dismiss closes the Reply panel', async () => {
  vi.useFakeTimers()
  try {
    const c = replyClient(1000)
    await c.boot()
    c.listReplyChain.mockImplementation(() => new Promise(() => {}))
    const opening = c.replies.open('A', root())
    await Promise.resolve()
    c.replies.dismiss('A')
    expect(vi.getTimerCount()).toBe(0)
    await opening
    await c.sync.close()
  } finally {
    vi.useRealTimers()
  }
})

it('refreshes at most once per read operation on repeated page-2 or page-3+ snapshot_expired, resets on manual retry, and succeeds after one expiry', async () => {
  const gen = root().history_generation
  const pageData = (afterSeq: number, asOfSeq: number) => {
    if (afterSeq === 0) return ok(replyPage({ history_generation: gen, as_of_seq: asOfSeq, observed_seq: asOfSeq, root_id: root().id, messages: [root()], has_more: true }))
    if (afterSeq === 1) return ok(replyPage({ history_generation: gen, as_of_seq: asOfSeq, observed_seq: asOfSeq, root_id: root().id, messages: [reply(2)], has_more: true }))
    return ok(replyPage({ history_generation: gen, as_of_seq: asOfSeq, observed_seq: asOfSeq, root_id: root().id, messages: [reply(3)], has_more: false }))
  }

  // Case 1: page 2 expires every time -> exactly 1 auto-refresh (4 calls: p1, p2-exp, p1, p2-exp), then error; manual retry gets fresh 1-refresh budget
  {
    const c = replyClient(); await c.boot()
    try {
      let calls = 0
      c.listReplyChain.mockImplementation(async (...args: unknown[]) => {
        const q = args[2] as { after_seq?: number; as_of_seq?: number } | undefined
        calls++
        if (calls > 20) return { ok: false, kind: 'network' }
        if ((q?.after_seq ?? 0) === 1 && q?.as_of_seq !== undefined) {
          return { ok: false, kind: 'http', status: 409, error: 'snapshot_expired' }
        }
        return pageData(q?.after_seq ?? 0, 10 + calls)
      })
      await c.replies.open('A', root())
      await c.replies.loadLatest('A')
      expect(calls).toBe(4)
      expect(c.replies.get('A').error).toBe(true)

      // Manual retry gets a fresh budget of 1 automatic refresh: p2-exp -> p1 -> p2-exp (+3 calls = 7)
      await c.replies.loadLatest('A')
      expect(calls).toBe(7)
      expect(c.replies.get('A').error).toBe(true)
    } finally { await c.sync.close() }
  }

  // Case 2: page 3 expires every time -> successful page 2 must NOT reset budget (6 calls: p1, p2, p3-exp, p1, p2, p3-exp), then error; manual retry succeeds when server stops expiring
  {
    const c = replyClient(); await c.boot()
    try {
      let calls = 0
      let expirePage3 = true
      c.listReplyChain.mockImplementation(async (...args: unknown[]) => {
        const q = args[2] as { after_seq?: number; as_of_seq?: number } | undefined
        calls++
        if (calls > 20) return { ok: false, kind: 'network' }
        if ((q?.after_seq ?? 0) === 2 && q?.as_of_seq !== undefined && expirePage3) {
          return { ok: false, kind: 'http', status: 409, error: 'snapshot_expired' }
        }
        return pageData(q?.after_seq ?? 0, 20 + calls)
      })
      await c.replies.open('A', root())
      await c.replies.loadLatest('A')
      expect(calls).toBe(6)
      expect(c.replies.get('A').error).toBe(true)

      expirePage3 = false
      await c.replies.loadLatest('A')
      expect(c.replies.get('A').error).toBe(false)
      expect(c.replies.get('A').messages.map(m => m.id)).toEqual(['id1', 'id2', 'id3'])
    } finally { await c.sync.close() }
  }

  // Case 3: one expiry on page 3, then success on refresh
  {
    const c = replyClient(); await c.boot()
    try {
      let calls = 0
      let expiredOnce = false
      c.listReplyChain.mockImplementation(async (...args: unknown[]) => {
        const q = args[2] as { after_seq?: number; as_of_seq?: number } | undefined
        calls++
        if ((q?.after_seq ?? 0) === 2 && q?.as_of_seq !== undefined && !expiredOnce) {
          expiredOnce = true
          return { ok: false, kind: 'http', status: 409, error: 'snapshot_expired' }
        }
        return pageData(q?.after_seq ?? 0, 30 + calls)
      })
      await c.replies.open('A', root())
      await c.replies.loadLatest('A')
      expect(calls).toBe(6)
      expect(c.replies.get('A').error).toBe(false)
      expect(c.replies.get('A').messages.map(m => m.id)).toEqual(['id1', 'id2', 'id3'])
    } finally { await c.sync.close() }
  }
})
