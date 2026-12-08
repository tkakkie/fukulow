import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelList, Result, TopicSummaryResponse } from './api'
import { deferred, flush, http, main, msg, ok, row, summary, unreadClient } from './unread-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it.each(['replayed Create', 'Message history', 'a settled Reply chain page'])('a tombstone from %s fences the first Unread baseline', async source => {
  const c = unreadClient()
  c.rows.length = 0
  c.summaries.clear()
  const baseline = (as_of_seq: number, count: number) => ok({
    history_generation: row().history_generation,
    channels: [row({ as_of_seq, unread_count: count, main_unread_count: 0,
      mention_unread_count: count, main_mention_unread_count: 0 })],
  })
  const pending = deferred<Result<ChannelList>>()
  try {
    await c.boot()
    const list = c.unreadApi.listChannels
    list.mockClear().mockReturnValueOnce(pending.promise).mockResolvedValue(baseline(16, 0))
    const first = c.unread.refresh()
    const tombstone = { ...msg(12, 'X'), version: 15, deleted: true }
    const later = { ...msg(13, 'X'), version: 16, deleted: true }
    if (source === 'replayed Create') {
      for (let seq = 4; seq < 12; seq++) c.event(msg(seq, null, 'me'))
      c.event(tombstone)
      c.event(later)
      c.event(tombstone)
    } else if (source === 'a settled Reply chain page') {
      await c.sync.settleHistory('A', [tombstone, later])
    } else {
      c.listMessages.mockResolvedValueOnce(ok({ history_generation: tombstone.history_generation,
        as_of_seq: 16, observed_seq: 16, messages: [tombstone, later], has_more: false }))
      await c.sync.getTimeline('A').loadLatest()
    }
    await flush()
    expect(list).toHaveBeenCalledTimes(1)
    pending.resolve(baseline(13, 1))
    await first
    expect(c.unread.get('A')).toMatchObject({ unreadCount: null, mentionUnreadCount: null })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(c.unread.get('A')).toMatchObject({ unreadCount: 0, mentionUnreadCount: 0 })
    if (source === 'replayed Create') c.event(tombstone)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(list).toHaveBeenCalledTimes(2)
  } finally { await c.sync.close() }
})

it('a replayed mutation already covered by Unread causes no list read', async () => {
  const c = unreadClient()
  c.rows.splice(0, 1, row({ as_of_seq: 10 }))
  try {
    await c.boot()
    c.unreadApi.listChannels.mockClear()
    c.handlers[0].onEvent({ type: 'message', kind: 'delete', seq: 5, message: {
      ...msg(1), version: 5, deleted: true,
    } })
    c.event(msg(4, null, 'me'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(c.unreadApi.listChannels).not.toHaveBeenCalled()
    expect(c.unread.get('A')).toMatchObject({ asOfSeq: 10, unreadCount: 3 })
  } finally { await c.sync.close() }
})

it('a current Topic projection cancels the failed summary retry', async () => {
  const c = unreadClient(); await c.boot()
  c.unreadApi.getTopicSummary.mockResolvedValueOnce({ ok: false, kind: 'network' })
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ unreadCount: null, error: true })
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, observed_seq: 4, has_more: false, topics: [summary('T', 4, 0, 2)] }))
  await c.topics.loadList('A'); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: 2, error: false })
  const n = c.unreadApi.getTopicSummary.mock.calls.length
  await vi.advanceTimersByTimeAsync(2000)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(n)
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: 2, error: false })
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})

it.each([
  { result: 'network failure', response: { ok: false, kind: 'network' } as Result<TopicSummaryResponse> },
  { result: 'Channel denial', response: http(404, 'channel not found') },
  { result: 'success', response: ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 5, observed_seq: 5, topic: summary('T', 5, 5, 0) }) },
])('a current Topic projection fences an in-flight summary $result and its queued refresh', async ({ response }) => {
  const c = unreadClient(); await c.boot()
  const old = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.getTopicSummary.mockReturnValueOnce(old.promise)
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  // A second reconnect queues another summary behind the pending request.
  c.handlers.at(-1)!.onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, observed_seq: 4, has_more: false, topics: [summary('T', 4, 0, 2)] }))
  await c.topics.loadList('A'); await flush()
  const n = c.unreadApi.getTopicSummary.mock.calls.length
  const recovered = c.unread.get('A').topics.T
  expect(recovered).toMatchObject({ position: 0, unreadCount: 2, error: false, stopped: false })
  old.resolve(response); await flush()
  expect(c.unread.get('A').topics.T).toEqual(recovered)
  expect(c.unread.get('A').stopped).toBe(false)
  await vi.advanceTimersByTimeAsync(2000)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(n)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})

it('refetches a Topic baseline below the bootstrap base on entry after navigation cancels its read', async () => {
  const c = unreadClient(); c.summaries.delete('T'); await c.boot()
  const fresh = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.getTopicSummary.mockClear(); c.unreadApi.getTopicSummary.mockReturnValue(fresh.promise)
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, has_more: false, topics: [summary('T', 2)] }))
  await c.topics.loadList('A'); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: null, error: false })
  await c.unread.enter(main)
  const before = c.unreadApi.getTopicSummary.mock.calls.length
  const id = await c.enter('T')
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(before + 1)
  expect(c.unread.get('A').entry?.boundary).toBeNull()
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, topic: summary('T', 2) })); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: 1 })
  expect(c.unread.get('A').entry).toMatchObject({ id, boundary: 0, unreadAtEntry: 1 })
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})

it.each([false, true])('refreshes a late stale Topic projection without repeated reads (summary already pending: %s)', async pending => {
  const c = unreadClient(); c.summaries.delete('T'); await c.boot()
  expect(c.sync.get().channels.A.cursor).toBe(3)
  const old = deferred<Result<TopicSummaryResponse>>(), fresh = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.getTopicSummary.mockClear()
  c.unreadApi.getTopicSummary.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  if (pending) await c.enter('T')
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, has_more: false, topics: [summary('T', 2)] }))
  await c.topics.loadList('A'); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledExactlyOnceWith('A', 'T')
  for (const seq of [4, 5, 6]) c.event(msg(seq))
  await c.topics.loadTopic('A', 'T'); await flush()
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(1)
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, topic: summary('T', 2) })); await flush()
  if (!pending) {
    expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(500)
  }
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(2)
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, topic: summary('T', 2) })); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: 1, error: false })
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(2)
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
