import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chooseBaseline, chooseChannelBaseline, scopeCount, sequenceToSubmit } from './unread-counts'
import { deferred, flush, http, main, msg, ok, row, summary, unreadClient } from './unread-test-helpers'
import { createUnreadSync } from './unread-sync'
import type { ChannelList, ReadPosition, Result, TimelinePage, TopicSummaryResponse } from './api'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('computes independent scope counts with baseline subtraction live overlap own sends and duplicate replay', () => {
  const records = [msg(1), msg(1), msg(2), msg(3, 'T'), msg(4), msg(4), msg(5, null, 'me')]
  expect(scopeCount({ asOfSeq: 2, readSeq: 0, count: 2, mentionCount: 0 }, 1, records, main, 'me')).toBe(2)
  expect(scopeCount({ asOfSeq: 2, readSeq: 0, count: 2, mentionCount: 0 }, 4, records, main, 'me')).toBe(0)
  expect(scopeCount({ asOfSeq: 2, readSeq: 0, count: 2, mentionCount: 0 }, 0, records, main, 'me')).toBe(3)
})
it('batched Topic snapshots equal independent scope counts with read progress own rows and duplicate replay', async () => {
  const c = unreadClient(); await c.boot()
  await c.topics.loadTopic('A', 'T'); await c.topics.loadTopic('A', 'U')
  const live = [msg(4, 'T'), msg(5, 'U'), msg(6, 'V', 'me'), msg(7, 'T'), msg(8, 'U'), msg(9), msg(10, 'T', 'me'), msg(11, 'U')]
  for (const m of [...live, live[0], live[3], live[7]]) c.event(m)
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 6, observed_seq: 6, has_more: false,
    topics: [summary('T', 4, 2, 1), summary('U', 5, 3, 1), summary('V', 6, 0, 0)] }))
  await c.topics.loadList('A'); await c.present([4, 7], 'T')
  const snapshot = c.unread.get('A'), records = [...c.history, ...live, live[0], live[3], live[7]]
  expect(snapshot.topics.T.position).toBe(7)
  for (const [topic, readSeq, count] of [['T', 2, 1], ['U', 3, 1], ['V', 0, 0]] as const) {
    const s = snapshot.topics[topic]
    expect(s.unreadCount, topic).toBe(scopeCount({ asOfSeq: 6, readSeq, count, mentionCount: 0 }, s.position!, records, { channel: 'A', topicId: topic }, 'me'))
  }
  expect(Object.fromEntries(Object.entries(snapshot.topics).map(([t, s]) => [t, s.unreadCount]))).toEqual({ T: 0, U: 3, V: 0 })
  expect(snapshot.main.unreadCount).toBe(scopeCount({ asOfSeq: 3, readSeq: 0, count: 1, mentionCount: 0 }, 0, records, main, 'me'))
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('chooses larger W then larger p0 then smaller counts including aggregate ties', () => {
  const b = { asOfSeq: 4, readSeq: 1, count: 3, mentionCount: 0 }
  expect(chooseBaseline(b, { asOfSeq: 3, readSeq: 4, count: 0, mentionCount: 0 })).toBe(b)
  expect(chooseBaseline(b, { ...b, asOfSeq: 5 }).asOfSeq).toBe(5)
  expect(chooseBaseline(b, { ...b, readSeq: 2, count: 2 }).count).toBe(2)
  expect(chooseBaseline(b, { ...b, count: 2 }).count).toBe(2)
  expect(chooseChannelBaseline(row({ unread_count: 1 }), row({ unread_count: 3 })).unread_count).toBe(1)
})
it('computes the highest presented prefix and stops at unseen rows and projection gaps', () => {
  const records = [msg(1), msg(2, null, 'me'), msg(3), msg(5)]
  expect(sequenceToSubmit(0, records, [{ after: 0, through: 5 }], new Set([1, 5]), main, 'me')).toBe(1)
  expect(sequenceToSubmit(0, records, [{ after: 0, through: 3 }, { after: 4, through: 5 }], new Set([1, 3, 5]), main, 'me')).toBe(3)
  expect(sequenceToSubmit(0, records, [{ after: 0, through: 5 }], new Set([1, 3, 5]), main, 'me')).toBe(5)
  expect(sequenceToSubmit(1, [msg(2, null, 'me')], [{ after: 1, through: 2 }], new Set([2]), main, 'me')).toBe(1)
})
it('computes Topic presentation using only rows in its Channel and Topic', () => {
  const records = [msg(1, 'T'), msg(2), msg(3, 'U'), msg(4, 'T', 'other', 'B'), msg(5, 'T', 'me'), msg(6, 'T'), msg(7, 'T')]
  const coverage = [{ after: 0, through: 7 }]
  const topic = { channel: 'A', topicId: 'T' }
  expect(sequenceToSubmit(0, records, coverage, new Set([1, 7]), topic, 'me')).toBe(1)
  expect(sequenceToSubmit(0, records, coverage, new Set([1, 6, 7]), topic, 'me')).toBe(7)
  expect(sequenceToSubmit(0, records, coverage, new Set([1, 6, 7]), main, 'me')).toBe(0)
  expect(sequenceToSubmit(0, records, coverage, new Set([1, 6, 7]), { ...topic, channel: 'B' }, 'me')).toBe(0)
})
it('keeps smaller same-W same-position Channel counts when a stale response arrives later', async () => {
  const c = unreadClient(); await c.boot()
  c.rows[0] = row({ unread_count: 1, main_unread_count: 0 }); await c.unread.refresh()
  c.rows[0] = row({ unread_count: 3 }); await c.unread.refresh()
  expect(c.unread.get('A').unreadCount).toBe(1)
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('serializes Channel-list refreshes across reconnect with only one queued fetch', async () => {
  const c = unreadClient(); await c.boot()
  const old = deferred<Result<ChannelList>>(), next = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
  const n = c.unreadApi.listChannels.mock.calls.length
  const pending = c.unread.refresh(); await flush()
  await c.unread.refresh(); await c.unread.refresh()
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250)
  c.handlers.at(-1)!.onReady(); await flush()
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 4 })] })); await pending; await flush()
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 2)
  next.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 4, main_unread_count: 0, unread_count: 0 })] })); await flush()
  expect(c.unread.get('A')).toMatchObject({ asOfSeq: 4, unreadCount: 0, main: { position: 4, unreadCount: 0 } })
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 2)
  await c.sync.close()
})
it.each([3, 4])('retries a Channel list below the bootstrap baseline until as_of_seq %s resolves main and aggregate counts', async asOfSeq => {
  const c = unreadClient()
  c.rows[0] = row({ as_of_seq: 2 })
  await c.boot()
  expect(c.sync.get().channels.A.cursor).toBe(3)
  expect(c.unread.get('A')).toMatchObject({ unreadCount: null, main: { unreadCount: null, error: false } })
  const n = c.unreadApi.listChannels.mock.calls.length
  await vi.advanceTimersByTimeAsync(499)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n)
  c.rows[0] = row({ as_of_seq: asOfSeq })
  await vi.advanceTimersByTimeAsync(1)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  expect(c.unread.get('A')).toMatchObject({ asOfSeq, unreadCount: 3, main: { unreadCount: 1, error: false } })
  await vi.advanceTimersByTimeAsync(30_000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it.each(['in flight', 'scheduled'])('recovers a Channel list below the bootstrap baseline after leaving fences a %s retry', async when => {
  const c = unreadClient()
  c.rows[0] = row({ as_of_seq: 2 })
  await c.boot()
  const stale = deferred<Result<ChannelList>>()
  if (when === 'in flight') c.unreadApi.listChannels.mockReturnValueOnce(stale.promise)
  const id = await c.enter()
  const n = c.unreadApi.listChannels.mock.calls.length
  expect(c.unread.get('A')).toMatchObject({ unreadCount: null, main: { unreadCount: null, error: false } })
  c.rows[0] = row({ as_of_seq: 4 })
  c.unread.leave(id); await flush()
  stale.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 2, unread_count: 9, main_unread_count: 9 })] })); await flush()
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  expect(c.unread.get('A')).toMatchObject({ asOfSeq: 4, unreadCount: 3, main: { unreadCount: 1, error: false } })
  await vi.advanceTimersByTimeAsync(30_000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('recovers a failed Channel list after leaving fences its scheduled retry', async () => {
  const c = unreadClient(); await c.boot()
  const id = await c.enter()
  c.unreadApi.listChannels.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.unread.refresh(); await flush()
  expect(c.unread.get('A')).toMatchObject({ unreadCount: null, error: true })
  const n = c.unreadApi.listChannels.mock.calls.length
  c.unread.leave(id); await flush()
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  expect(c.unread.get('A')).toMatchObject({ unreadCount: 3, error: false, main: { unreadCount: 1 } })
  await vi.advanceTimersByTimeAsync(30_000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it.each([
  { rule: 'larger as_of_seq', fresh: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 1, main_unread_count: 3, unread_count: 3 }),
    stale: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, read_seq: 0, main_unread_count: 2, unread_count: 2 }) },
  { rule: 'larger read_seq at equal as_of_seq', fresh: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 4, main_unread_count: 0, unread_count: 0 }),
    stale: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 1, main_unread_count: 3, unread_count: 3 }) },
  { rule: 'smaller main counts at equal as_of_seq and read_seq', fresh: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 1, main_unread_count: 1, unread_count: 1 }),
    stale: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 1, main_unread_count: 3, unread_count: 3 }) },
  { rule: 'smaller Topic counts at equal as_of_seq and read_seq', fresh: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 1, main_unread_count: 1, unread_count: 1 }),
    stale: row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 1, main_unread_count: 1, unread_count: 3 }) },
])('selects $rule through production refresh in both serial freshness orders', async ({ fresh, stale }) => {
  // These are later-issued stale snapshots, not overlapping requests completing in reverse order.
  for (const responses of [[fresh, stale], [stale, fresh]]) {
    const c = unreadClient(); await c.boot(); c.event(msg(5)); await flush()
    const n = c.unreadApi.listChannels.mock.calls.length
    for (const response of responses) {
      c.unreadApi.listChannels.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [response] })); await c.unread.refresh()
    }
    expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 2)
    expect(c.unread.get('A')).toMatchObject({ asOfSeq: fresh.as_of_seq, unreadCount: fresh.unread_count + 1,
      main: { position: fresh.read_seq, unreadCount: fresh.main_unread_count + 1 } })
    await c.sync.close()
  }
})
it('fences a timed-out Channel list when its older response arrives after the retry baseline', async () => {
  const c = unreadClient(); await c.boot(); c.event(msg(5)); await flush()
  const old = deferred<Result<ChannelList>>(), retry = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(old.promise).mockReturnValueOnce(retry.promise)
  const n = c.unreadApi.listChannels.mock.calls.length
  const pending = c.unread.refresh(); await flush()
  await vi.advanceTimersByTimeAsync(999)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  await vi.advanceTimersByTimeAsync(1); await pending
  expect(c.unread.get('A').unreadCount).toBeNull()
  await vi.advanceTimersByTimeAsync(499)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  await vi.advanceTimersByTimeAsync(1)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 2)
  retry.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 4, main_unread_count: 0, unread_count: 0 })] })); await flush()
  const fresh = c.unread.get('A')
  expect(fresh).toMatchObject({ asOfSeq: 4, unreadCount: 1, main: { position: 4, unreadCount: 1 } })
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, read_seq: 0, main_unread_count: 2, unread_count: 2 })] })); await flush()
  expect(c.unread.get('A')).toEqual(fresh)
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 2)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('deduplicates baseline live echo replay and paging by Channel seq while leaving the protocol unchanged', async () => {
  const c = unreadClient(); await c.boot()
  const cursor = c.sync.get().channels.A.cursor
  c.event(msg(4)); c.event(msg(4)); c.event(msg(2, 'T')); c.event(msg(5, null, 'me')); await flush()
  expect(c.unread.get('A').unreadCount).toBe(4)
  c.rows[0] = row({ as_of_seq: 5, main_unread_count: 2, unread_count: 4 }); await c.unread.refresh()
  expect(c.unread.get('A').unreadCount).toBe(4)
  await c.topics.loadTopic('A', 'T')
  expect(c.unread.get('A').topics.T.unreadCount).toBe(1)
  expect(c.sync.get().channels.A.cursor).toBe(5); expect(cursor).toBe(3)
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await c.sync.close()
})
it('leaves live-only Topics unresolved until their W-relative summary is loaded', async () => {
  const c = unreadClient(); await c.boot()
  c.event(msg(4, 'New')); await flush()
  expect(c.unread.get('A').topics.New).toBeUndefined()
  expect(c.unread.get('A').unreadCount).toBe(4)
  c.summaries.set('New', summary('New', 4, 0, 1))
  c.unreadApi.getTopicSummary.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, observed_seq: 4, topic: summary('New', 4, 0, 1) }))
  await c.topics.loadSummary('A', 'New'); await flush()
  expect(c.unread.get('A').topics.New.unreadCount).toBe(1)
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await c.sync.close()
})
it('recovers a Topic baseline below the bootstrap base after leaving fences its summary read', async () => {
  const c = unreadClient(); await c.boot()
  const id = await c.enter()
  const old = deferred<Result<TopicSummaryResponse>>(), fresh = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.getTopicSummary.mockClear()
  c.unreadApi.getTopicSummary.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, has_more: false, topics: [summary('V', 2)] }))
  await c.topics.loadList('A'); await flush()
  expect(c.unread.get('A').topics.V).toMatchObject({ position: 0, unreadCount: null, error: false })
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(1)
  c.unread.leave(id); await flush()
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(2)
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, topic: summary('V', 3, 0, 2) })); await flush()
  expect(c.unread.get('A').topics.V.unreadCount).toBeNull()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, topic: summary('V', 3, 0, 1) })); await flush()
  expect(c.unread.get('A').topics.V).toMatchObject({ position: 0, unreadCount: 1, error: false })
  await vi.advanceTimersByTimeAsync(30_000)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(2)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('retries a first Topic summary below the trusted bootstrap base until a current baseline arrives', async () => {
  const c = unreadClient(); c.summaries.delete('T'); await c.boot()
  expect(c.sync.get().channels.A.cursor).toBe(3)
  expect(c.unread.get('A').topics.T).toBeUndefined()
  c.unreadApi.getTopicSummary.mockClear()
  const fresh = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.getTopicSummary.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, topic: summary('T', 2) }))
    .mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, observed_seq: 2, topic: summary('T', 2) })).mockReturnValueOnce(fresh.promise)
  await c.enter('T')
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  expect(c.unread.get('A').entry?.boundary).toBeNull()
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledExactlyOnceWith('A', 'T')
  await vi.advanceTimersByTimeAsync(499)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(2)
  expect(c.unread.get('A').topics.T).toMatchObject({ unreadCount: null, error: true })
  await vi.advanceTimersByTimeAsync(999)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(3)
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, topic: summary('T', 2) })); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: 1, error: false, stopped: false })
  expect(c.unread.get('A').entry).toMatchObject({ boundary: 0, unreadAtEntry: 1 })
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(3)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it.each([null, 'T'])('replays confirmed presentations buffered before the %s baseline resolves', async topicId => {
  const c = unreadClient(), baseline = deferred<Result<ChannelList>>(), topic = deferred<Result<TopicSummaryResponse>>()
  if (topicId === null) c.unreadApi.listChannels.mockReturnValue(baseline.promise)
  else c.summaries.delete(topicId)
  await c.boot()
  if (topicId !== null) c.unreadApi.getTopicSummary.mockReturnValue(topic.promise)
  c.event(msg(4, topicId)); await flush()
  const mark = deferred<Result<ReadPosition>>(); c.unreadApi.markRead.mockReturnValueOnce(mark.promise)
  const id = await c.enter(topicId)
  expect(c.unread.get('A').entry?.boundary).toBeNull()
  c.unread.presented(id, [1, 2, 3, 4, 99]); await flush()
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  const position = topicId === null ? 1 : 2
  if (topicId === null) baseline.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: position, main_unread_count: 1 })] }))
  else topic.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, observed_seq: 4, topic: summary(topicId, 4, position, 1) }))
  await flush()
  expect(c.unread.get('A').entry).toMatchObject({ boundary: position, unreadAtEntry: 1 })
  expect(c.unreadApi.markRead).toHaveBeenCalledExactlyOnceWith({ channel: 'A', topicId }, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 4 })
  mark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 4 })); await flush()
  const scope = topicId === null ? c.unread.get('A').main : c.unread.get('A').topics[topicId]
  expect(scope).toMatchObject({ position: 4, unreadCount: 0 })
  expect(c.unread.get('A').entry?.boundary).toBe(position)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it.each(['visibility', 'navigation', 'unwatch', 'C9', 'Account replacement', 'Organization switch'] as const)('discards unresolved presentation intents after %s', async reason => {
  const c = unreadClient(); c.summaries.delete('T'); await c.boot()
  const fresh = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.getTopicSummary.mockReturnValue(fresh.promise)
  const id = await c.enter('T'); c.unread.presented(id, [2])
  expect(c.unread.get('A').entry?.boundary).toBeNull()
  if (reason === 'visibility') { c.unread.visibility(false); c.unread.visibility(true) }
  if (reason === 'navigation') c.unread.leave()
  if (reason === 'unwatch') await c.sync.unwatch('A')
  if (reason === 'C9') await c.sync.channelUnavailable('A')
  if (reason === 'Account replacement') await c.sync.replaceSession('next')
  if (reason === 'Organization switch') await c.sync.close()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, topic: summary('T', 2) })); await flush()
  await vi.advanceTimersByTimeAsync(500)
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  if (reason === 'visibility') {
    c.unread.presented(id, [2]); await flush()
    expect(c.unreadApi.markRead).toHaveBeenCalledExactlyOnceWith({ channel: 'A', topicId: 'T' }, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 2 })
  }
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('collects Topic-list baselines outside the loaded main timeline without marking or entering them', async () => {
  const c = unreadClient()
  c.topicsApi.listTimeline.mockResolvedValueOnce(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, has_more: true,
    items: [{ kind: 'topic', topic: summary('U', 3) }] }))
  await c.boot()
  expect(c.unread.get('A').topics.T).toBeUndefined()
  await c.topics.loadList('A'); await flush()
  expect(c.topics.get('A').lines.map(l => l.kind === 'topic' ? l.topicId : null)).toEqual(['U'])
  expect(c.topics.get('A').topics.map(t => t.topicId)).toEqual(['T', 'U'])
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: 1 })
  expect(c.unread.get('A').topics.U.unreadCount).toBe(1)
  expect(c.unread.get('A').entry).toBeNull(); expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await c.sync.close()
})
it('marks only presented main rows and keeps hidden Topic Messages Unread', async () => {
  const c = unreadClient(); await c.boot(); await c.present([1, 2, 3])
  expect(c.unreadApi.markRead).toHaveBeenCalledExactlyOnceWith(main, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  expect(c.unread.get('A').topics.T.unreadCount).toBe(1)
  expect(c.unread.get('A').unreadCount).toBe(2)
  await c.sync.close()
})
it.each(['hidden', 'background', 'replay', 'prefetch', 'gap fill', 'off-screen older page', 'pending send', 'Topic summary', 'Reply panel'] as const)('does not mark from %s without a visible confirmed row intent', async source => {
  const c = unreadClient(); await c.boot(); const id = await c.enter()
  if (source === 'hidden' || source === 'background') { c.unread.visibility(false); c.unread.presented(id, [1]) }
  else if (source === 'pending send') c.unread.presented(id, [99])
  else if (source === 'Topic summary') c.unread.presented(id, [2, 3])
  else { c.event(msg(4)); await c.topics.loadMain('A'); await c.topics.loadTopic('A', 'T') }
  await flush(); expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  c.unread.visibility(true); c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead).toHaveBeenCalledExactlyOnceWith(main, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })
  await c.sync.close()
})
it('own confirmed sends neither count nor advance and skipped unseen rows are never marked', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter()
  c.event(msg(4, null, 'me')); c.event(msg(5)); await flush()
  expect(c.unread.get('A').unreadCount).toBe(4)
  c.unread.presented(id, [4, 5]); await flush(); expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead).toHaveBeenCalledExactlyOnceWith(main, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 5 })
  expect(c.unread.get('A').unreadCount).toBe(2)
  await c.sync.close()
})
it('coalesces duplicate intents and queues only the highest update per scope', async () => {
  const c = unreadClient(); await c.boot()
  const d = deferred<Result<ReadPosition>>(); c.unreadApi.markRead.mockReturnValueOnce(d.promise)
  const id = await c.present([1]); c.unread.presented(id, [1]); c.event(msg(4)); c.unread.presented(id, [4]); c.event(msg(5)); c.unread.presented(id, [5]); await flush()
  expect(c.unreadApi.markRead).toHaveBeenCalledTimes(1)
  d.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(call => call[1])).toEqual([{ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 }, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 5 }])
  expect(c.unread.get('A').main.position).toBe(5)
  await c.sync.close()
})
it('retries a lost persisted response with the same value before a higher queued intent', async () => {
  const c = unreadClient(); await c.boot()
  c.unreadApi.markRead.mockResolvedValueOnce({ ok: false, kind: 'network' })
  const id = await c.present([1]); c.event(msg(4)); c.unread.presented(id, [4]); await flush()
  await vi.advanceTimersByTimeAsync(500); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(call => call[1].read_seq)).toEqual([1, 1, 4])
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('times out and fences reversed mark responses while merging positions by max', async () => {
  const c = unreadClient(); await c.boot()
  const old = deferred<Result<ReadPosition>>(); c.unreadApi.markRead.mockReturnValueOnce(old.promise)
  const id = await c.present([1]); c.event(msg(4)); c.unread.presented(id, [4])
  await vi.advanceTimersByTimeAsync(1500); await flush()
  expect(c.unread.get('A').main.position).toBe(4)
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })); await flush()
  expect(c.unread.get('A').main.position).toBe(4)
  await c.sync.close()
})
it('merges a delayed successful mark by max after a fresh REST baseline advances the position', async () => {
  const c = unreadClient(); await c.boot()
  const mark = deferred<Result<ReadPosition>>(); c.unreadApi.markRead.mockReturnValueOnce(mark.promise)
  await c.present([1])
  expect(c.unreadApi.markRead).toHaveBeenCalledExactlyOnceWith(main, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })
  c.rows[0] = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 10, read_seq: 10, main_unread_count: 0, unread_count: 2 })
  await c.unread.refresh(); expect(c.unread.get('A').main.position).toBe(10)
  mark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })); await flush()
  expect(c.unread.get('A').main.position).toBe(10)
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('queues a fresh Topic summary behind reconnect and stays unresolved until its baseline supports the concurrent position', async () => {
  const c = unreadClient(); await c.boot()
  const mark = deferred<Result<ReadPosition>>(), old = deferred<Result<TopicSummaryResponse>>(), fresh = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.markRead.mockReturnValueOnce(mark.promise)
  await c.present([2], 'T')
  c.unreadApi.getTopicSummary.mockReturnValueOnce(old.promise).mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, topic: summary('U', 3) }))
    .mockReturnValueOnce(fresh.promise)
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  const n = c.unreadApi.getTopicSummary.mock.calls.length
  mark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 20 })); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 20, unreadCount: null })
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(n)
  const observed: (number | null)[] = []
  const release = c.unread.subscribe(() => { observed.push(c.unread.get('A').topics.T.unreadCount) })
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 20, observed_seq: 20, topic: summary('T', 20, 1, 18) })); await flush()
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(n + 1)
  expect(c.unreadApi.getTopicSummary).toHaveBeenLastCalledWith('A', 'T')
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 20, observed_seq: 20, topic: summary('T', 20, 2, 18) })); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  expect(observed.every(count => count === null)).toBe(true)
  c.unreadApi.getTopicSummary.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 20, observed_seq: 20, topic: summary('T', 20, 20, 0) }))
  await vi.advanceTimersByTimeAsync(500); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 20, unreadCount: 0, error: false })
  release(); await c.sync.close()
})
it('accepts a server clamp without repeated subtraction and stays zero after a fresh baseline', async () => {
  const c = unreadClient(); await c.boot(); c.event(msg(4))
  c.unreadApi.markRead.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 }))
  const id = await c.present([1, 4]); expect(c.unread.get('A').main.position).toBe(1)
  expect(c.unread.get('A').main.unreadCount).toBe(1)
  c.unread.presented(id, [4]); await flush()
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  c.rows[0] = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 4, main_unread_count: 0, unread_count: 2 }); await c.unread.refresh()
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('requires a fresh baseline for a persisted position beyond the submitted loaded prefix', async () => {
  const c = unreadClient(); await c.boot()
  const d = deferred<Result<ChannelList>>(); c.unreadApi.listChannels.mockReturnValueOnce(d.promise)
  c.unreadApi.markRead.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 20 }))
  await c.present([1]); expect(c.unread.get('A').main.unreadCount).toBeNull()
  d.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 20, read_seq: 20, main_unread_count: 0, unread_count: 2 })] })); await flush()
  expect(c.unread.get('A').main.position).toBe(20); expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('honors Retry-After backoff and never resamples an uncertain intent', async () => {
  const c = unreadClient(); await c.boot()
  c.unreadApi.markRead.mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 3000 })
  const id = await c.present([1]); c.event(msg(4)); c.unread.presented(id, [4])
  await vi.advanceTimersByTimeAsync(2999); expect(c.unreadApi.markRead).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1, 1, 4])
  await c.sync.close()
})
it.each([400, 403, 404])('never retries definite mark %s and preserves other targets', async status => {
  const c = unreadClient(); c.rows.push(row({ id: 'B' })); await c.boot(); await c.sync.watch('B'); await flush()
  c.unreadApi.markRead.mockResolvedValueOnce(http(status, 'channel not found'))
  const id = await c.present([1]); c.unread.presented(id, [1]); await vi.advanceTimersByTimeAsync(30000)
  expect(c.unreadApi.markRead).toHaveBeenCalledTimes(1)
  expect(c.unread.get('A').main.position).toBe(0); expect(c.sync.get().channels.A.state).toBe('ready'); expect(c.unread.get('B').stopped).toBe(false)
  const b = (await c.unread.enter({ channel: 'B', topicId: null }))!
  c.unread.presented(b, [1]); await flush()
  expect(c.unreadApi.markRead).toHaveBeenLastCalledWith({ channel: 'B', topicId: null }, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })
  await c.present([2], 'T'); expect(c.unreadApi.markRead).toHaveBeenCalledTimes(3)
  await c.sync.close()
})
it('a Topic 404 stops only that Topic until explicit view selection', async () => {
  const c = unreadClient(); await c.boot(); c.unreadApi.markRead.mockResolvedValueOnce(http(404, 'topic_not_found'))
  const id = await c.present([2], 'T'); c.unread.presented(id, [2]); await vi.advanceTimersByTimeAsync(30000)
  expect(c.unreadApi.markRead).toHaveBeenCalledTimes(1); expect(c.unread.get('A').stopped).toBe(false)
  await c.present([1]); expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('Topic-only mark refetches the aggregate without changing main or guessing it lower', async () => {
  const c = unreadClient(); c.rows[0] = row({ main_unread_count: 0, unread_count: 1 }); await c.boot()
  const d = deferred<Result<ChannelList>>(); c.unreadApi.listChannels.mockReturnValueOnce(d.promise)
  await c.present([2], 'T')
  expect(c.unread.get('A').topics.T.unreadCount).toBe(0)
  expect(c.unread.get('A').main.position).toBe(0); expect(c.unread.get('A').unreadCount).toBe(1)
  d.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ main_unread_count: 0, unread_count: 0 })] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(0); expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('reading some Topics drops only their counts and reapplies each live Topic suffix exactly once', async () => {
  const c = unreadClient(); await c.boot()
  const d = deferred<Result<ChannelList>>(); c.unreadApi.listChannels.mockReturnValueOnce(d.promise)
  await c.present([2], 'T'); c.event(msg(4, 'T')); c.event(msg(5, 'U')); c.event(msg(5, 'U')); await flush()
  expect(c.unread.get('A').unreadCount).toBe(5)
  d.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 4, unread_count: 3 })] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(4)
  expect(c.unread.get('A').topics.T.unreadCount).toBe(1)
  expect(c.unread.get('A').topics.U.unreadCount).toBe(2)
  expect(c.unread.get('A').main.unreadCount).toBe(1)
  await c.sync.close()
})
it('coalesces pre-confirmation refetches and rejects stale and lower-W aggregate responses', async () => {
  const c = unreadClient(); await c.boot()
  const old = deferred<Result<ChannelList>>(), fresh = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  const before = c.unreadApi.listChannels.mock.calls.length
  void c.unread.refresh(); await flush(); await c.present([2], 'T')
  void c.unread.refresh(); void c.unread.refresh(); await flush()
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(before + 1)
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 4, unread_count: 4 })] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(3)
  expect(c.unread.get('A').asOfSeq).toBe(3)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(before + 2)
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 4, unread_count: 3 })] })); await flush()
  c.rows[0] = row({ as_of_seq: 2, unread_count: 3 }); await c.unread.refresh()
  expect(c.unread.get('A').unreadCount).toBe(3)
  await c.sync.close()
})
it('keeps the last REST counts on unwatch and ignores subsequent live updates and stale reads', async () => {
  const c = unreadClient(); await c.boot(); c.event(msg(4)); expect(c.unread.get('A').unreadCount).toBe(4)
  const d = deferred<Result<ChannelList>>(); c.unreadApi.listChannels.mockReturnValueOnce(d.promise); void c.unread.refresh(); await flush()
  const n = c.unreadApi.listChannels.mock.calls.length
  await c.sync.unwatch('A'); c.event(msg(5)); d.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ unread_count: 20 })] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(3); expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n)
  await c.sync.close()
})
it('refetches Channel baselines and loaded Topic positions on reconnect', async () => {
  const c = unreadClient(); await c.boot(); const n = c.unreadApi.listChannels.mock.calls.length
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(500); c.handlers.at(-1)!.onReady(); await flush()
  expect(c.unreadApi.listChannels.mock.calls.length).toBeGreaterThan(n)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledWith('A', 'T')
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledWith('A', 'U')
  await c.sync.close()
})
it('C9 cancels retries discards list entries and other reconnects cannot revive it until selection', async () => {
  const c = unreadClient(); await c.boot(); await c.sync.watch('B'); await flush()
  c.unreadApi.markRead.mockResolvedValueOnce({ ok: false, kind: 'network' }); await c.present([1])
  c.unreadApi.getTopicSummary.mockClear()
  c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' }); await vi.advanceTimersByTimeAsync(1000)
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(500); c.handlers.at(-1)!.onReady(); await flush()
  expect(c.unreadApi.markRead).toHaveBeenCalledTimes(1)
  expect(c.unread.get('A').unreadCount).toBeNull(); expect(c.unread.get('A').stopped).toBe(true)
  expect(c.unreadApi.getTopicSummary.mock.calls.every(x => x[0] !== 'A')).toBe(true)
  await c.sync.watch('A'); await flush(); await c.present([1])
  expect(c.unreadApi.markRead).toHaveBeenCalledTimes(2)
  await c.sync.close()
})
it.each(['navigation', 'unwatch', 'access loss and re-grant', 'C8 reset', 'Organization switch', 'Account replacement'] as const)('fences delayed count mark and retry work after %s', async reason => {
  const c = unreadClient(); await c.boot()
  const mark = deferred<Result<ReadPosition>>(), list = deferred<Result<ChannelList>>()
  c.unreadApi.markRead.mockReturnValueOnce(mark.promise); await c.present([1])
  c.unreadApi.listChannels.mockReturnValueOnce(list.promise); void c.unread.refresh(); await flush()
  if (reason === 'navigation') c.unread.leave()
  if (reason === 'unwatch') await c.sync.unwatch('A')
  if (reason === 'access loss and re-grant') { await c.sync.channelUnavailable('A'); await c.sync.watch('A'); await flush() }
  if (reason === 'C8 reset') { c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(500); c.handlers.at(-1)!.onReady(); await flush()
    c.handlers.at(-1)!.onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 0 }); await flush() }
  if (reason === 'Organization switch') await c.sync.close()
  if (reason === 'Account replacement') await c.sync.replaceSession('new')
  const snapshot = c.unread.get('A'), n = c.unreadApi.markRead.mock.calls.length
  mark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 99 })); list.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 99, read_seq: 99, unread_count: 99 })] })); await flush()
  await vi.advanceTimersByTimeAsync(2000); await flush()
  expect(c.unread.get('A').main.position).not.toBe(99); expect(c.unread.get('A').unreadCount).not.toBe(99)
  expect(c.unreadApi.markRead).toHaveBeenCalledTimes(n)
  if (reason === 'navigation') expect(c.unread.get('A')).toEqual(snapshot)
  await c.sync.close()
})
it.each(['navigation', 'unwatch', 'C9', 'C8', 'Organization switch', 'Account replacement'] as const)('cancels an already scheduled uncertain retry after %s', async reason => {
  const c = unreadClient(); await c.boot(); c.unreadApi.markRead.mockResolvedValueOnce({ ok: false, kind: 'network' }); await c.present([1])
  if (reason === 'navigation') c.unread.leave()
  if (reason === 'unwatch') await c.sync.unwatch('A')
  if (reason === 'C9') await c.sync.channelUnavailable('A')
  if (reason === 'C8') { c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
    c.handlers.at(-1)!.onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 0 }); await flush() }
  if (reason === 'Organization switch') await c.sync.close()
  if (reason === 'Account replacement') await c.sync.replaceSession('new')
  await vi.advanceTimersByTimeAsync(2000); expect(c.unreadApi.markRead).toHaveBeenCalledTimes(1)
  await c.sync.close()
})
it.each(['navigation', 'unwatch', 'C9', 'C8', 'Organization switch', 'Account replacement'] as const)('preserves same-session late 401 except after %s Account replacement', async reason => {
  const c = unreadClient(); await c.boot(); const d = deferred<Result<ReadPosition>>()
  c.unreadApi.markRead.mockReturnValueOnce(d.promise); await c.present([1])
  if (reason === 'navigation') c.unread.leave()
  if (reason === 'unwatch') await c.sync.unwatch('A')
  if (reason === 'C9') await c.sync.channelUnavailable('A')
  if (reason === 'C8') { c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush(); c.handlers.at(-1)!.onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 0 }); await flush() }
  if (reason === 'Organization switch') await c.sync.close()
  if (reason === 'Account replacement') await c.sync.replaceSession('new')
  d.resolve(http(401)); await flush()
  expect(c.onSessionEnded).toHaveBeenCalledTimes(reason === 'Account replacement' ? 0 : 1)
  await c.sync.close()
})

it.each([401, 404])('late Unread HTTP %s after timeout retains only its Session authority', async status => {
  for (const replace of [false, true]) {
    const c = unreadClient(), response = deferred<Result<ChannelList>>()
    await c.boot()
    c.unreadApi.listChannels.mockReturnValueOnce(response.promise)
    const waiting = c.unread.refresh()
    await vi.advanceTimersByTimeAsync(1000); await waiting
    if (replace) await c.sync.replaceSession('next')

    response.resolve(http(status, status === 404 ? 'organization_unavailable' : undefined)); await flush()
    expect(c.onSessionEnded).toHaveBeenCalledTimes(!replace && status === 401 ? 1 : 0)
    expect(c.sync.get().organization).toBe(!replace && status === 404 ? 'unavailable' : 'available')
    expect(c.sync.get().running).toBe(replace)
    await c.sync.close()
    expect(vi.getTimerCount()).toBe(0)
  }
})
it('organization_unavailable and 4003 stop only their Organization while 4001 ends the Session', async () => {
  const a = unreadClient(), b = unreadClient(); await a.boot(); await b.boot()
  a.unreadApi.markRead.mockResolvedValueOnce(http(404, 'organization_unavailable')); await a.present([1])
  expect(a.sync.get().organization).toBe('unavailable'); expect(b.sync.get().organization).toBe('available')
  b.handlers[0].onClose(4003); expect(b.sync.get().organization).toBe('unavailable')
  await a.sync.close(); await b.sync.close()
  const c = unreadClient(); await c.boot(); c.handlers[0].onClose(4001); await flush()
  expect(c.onSessionEnded).toHaveBeenCalledTimes(1); expect(c.unread.get('A').unreadCount).toBeNull()
  await c.sync.close()
})
it('retains a visit boundary while positions advance and takes a new boundary on the next entry', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter()
  expect(c.unread.get('A').entry).toMatchObject({ boundary: 0, unreadAtEntry: 1, firstUnread: { created_seq: 1 }, needsOlder: false })
  c.unread.presented(id, [1]); await flush(); await c.unread.refresh()
  expect(c.unread.get('A').entry?.boundary).toBe(0); expect(c.unread.get('A').main.position).toBe(1)
  // The stale list is below the confirmed position; the next visit waits for recovery.
  await c.enter(); expect(c.unread.get('A').entry).toMatchObject({ boundary: null, unreadAtEntry: null })
  c.rows[0] = row({ read_seq: 1, main_unread_count: 0, unread_count: 2 })
  await c.unread.refresh()
  expect(c.unread.get('A').entry).toMatchObject({ boundary: 1, unreadAtEntry: 0, firstUnread: null })
  await c.sync.close()
})
it('submits presented reads once stale-list recovery succeeds even after latest window shift and keeps badges hidden until then', async () => {
  const c = unreadClient()
  // Initial sync only covers 5..6; older page 1..4 comes from main projection.
  c.history.splice(0, c.history.length, msg(5), msg(6))
  c.rows[0] = row({ as_of_seq: 6, read_seq: 0, main_unread_count: 6, unread_count: 6 })
  c.topicsApi.listTimeline
    .mockResolvedValueOnce(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 6, observed_seq: 6, has_more: false, items: [msg(1), msg(2), msg(3), msg(4)].map(message => ({ kind: 'message' as const, message })) }))
    .mockResolvedValueOnce(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 6, observed_seq: 6, has_more: true, items: [msg(5), msg(6)].map(message => ({ kind: 'message' as const, message })) }))
  await c.sync.start(); c.handlers[0].onReady(); await c.sync.watch('A'); await flush()
  c.handlers[0].onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 6 }); await flush()
  const id = await c.enter()
  c.unread.presented(id, [1, 2]); await flush()
  expect(c.unread.get('A').main.position).toBe(2)
  // An in-flight Channel list snapshot started before PUT /read returns read_seq: 0.
  c.unread.activitySnapshot([row({ as_of_seq: 6, read_seq: 0, main_unread_count: 6, unread_count: 6 })])
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  expect(c.unread.get('A').main.mentionUnreadCount).toBeNull()
  expect(c.unread.get('A').unreadCount).toBeNull()
  expect(c.unread.get('A').mentionUnreadCount).toBeNull()
  expect(c.unread.get('A').main.error).toBe(true)
  // Present 3..4 while recovery is pending: blocked, badges stay hidden.
  c.unread.presented(id, [3, 4]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
  // Shift main projection to latest 5..6 before recovery completes (as clicking load-latest does).
  await c.topics.loadMainLatest('A')
  c.unread.presented(id, [5, 6]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  expect(c.unread.get('A').unreadCount).toBeNull()
  // Once recovery succeeds, retained presentations + coverage submit through 6 without re-presenting.
  c.unread.activitySnapshot([row({ as_of_seq: 6, read_seq: 2, main_unread_count: 4, unread_count: 4 })]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2, 6])
  expect(c.unread.get('A').main.position).toBe(6)
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  expect(c.unread.get('A').unreadCount).toBe(0)
  expect(c.unread.get('A').main.error).toBe(false)
  await c.sync.close()
})
it('stops recovered main-scope read at the row before an unseen row in the retained range', async () => {
  const c = unreadClient()
  c.history.splice(0, c.history.length, msg(5), msg(6))
  c.rows[0] = row({ as_of_seq: 6, read_seq: 0, main_unread_count: 6, unread_count: 6 })
  c.topicsApi.listTimeline
    .mockResolvedValueOnce(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 6, observed_seq: 6, has_more: false, items: [msg(1), msg(2), msg(3), msg(4)].map(message => ({ kind: 'message' as const, message })) }))
    .mockResolvedValueOnce(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 6, observed_seq: 6, has_more: true, items: [msg(5), msg(6)].map(message => ({ kind: 'message' as const, message })) }))
  await c.sync.start(); c.handlers[0].onReady(); await c.sync.watch('A'); await flush()
  c.handlers[0].onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 6 }); await flush()
  const id = await c.enter()
  c.unread.presented(id, [1, 2]); await flush()
  expect(c.unread.get('A').main.position).toBe(2)
  // Stale snapshot puts main scope into recovery.
  c.unread.activitySnapshot([row({ as_of_seq: 6, read_seq: 0, main_unread_count: 6, unread_count: 6 })])
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  // Present 3 (leaving 4 unseen), shift to latest 5..6, and present 5..6.
  c.unread.presented(id, [3]); await flush()
  await c.topics.loadMainLatest('A')
  c.unread.presented(id, [5, 6]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
  // Recovery submits through 3 and stops before unseen Message 4.
  c.unread.activitySnapshot([row({ as_of_seq: 6, read_seq: 2, main_unread_count: 4, unread_count: 4 })]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2, 3])
  expect(c.unread.get('A').main).toMatchObject({ position: 3, unreadCount: 3 })
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('blocks new read submission while an ahead-of-intent mark position awaits recovery, then submits on recovery', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter()
  c.event(msg(4)); c.event(msg(5)); c.event(msg(6))
  const list = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(list.promise)
  c.unreadApi.markRead.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 5 }))
  c.unread.presented(id, [1]); await flush()
  expect(c.unread.get('A').main.position).toBe(5)
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  c.unread.presented(id, [6]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  list.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 6, read_seq: 5, main_unread_count: 1, unread_count: 3 })] })); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1, 6])
  expect(c.unread.get('A').main.position).toBe(6)
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('blocks read submission during a stale baseline that predates a deletion, then submits on recovery', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter()
  c.event(msg(4))
  c.event(msg(5))
  c.event({ ...msg(4), version: 6, deleted: true })
  // Snapshot at watermark 5 includes Message 4 but predates its deletion at version 6.
  c.unread.activitySnapshot([row({ as_of_seq: 5, read_seq: 0, main_unread_count: 3, unread_count: 5 })])
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  c.unread.activitySnapshot([row({ as_of_seq: 6, read_seq: 0, main_unread_count: 2, unread_count: 4 })]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  expect(c.unread.get('A').main.position).toBe(1)
  await c.sync.close()
})
it('submits a read queued before recovery started once recovery succeeds without a new presentation', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter()
  c.event(msg(4)); c.event(msg(5)); c.event(msg(6))
  const firstMark = deferred<Result<ReadPosition>>()
  const list = deferred<Result<ChannelList>>()
  c.unreadApi.markRead.mockReturnValueOnce(firstMark.promise)
  c.unreadApi.listChannels.mockReturnValueOnce(list.promise)
  // Start mark for 1, then present 6 while 1 is in flight so 6 is queued.
  c.unread.presented(id, [1]); await flush()
  c.unread.presented(id, [4, 5, 6]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  // Mark 1 resolves ahead of intent (persisted 5), starting recovery; queued 6 must wait.
  firstMark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 5 })); await flush()
  expect(c.unread.get('A').main.position).toBe(5)
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  // When recovery completes, 6 is submitted without any new presentation.
  list.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 6, read_seq: 5, main_unread_count: 1, unread_count: 3 })] })); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1, 6])
  expect(c.unread.get('A').main.position).toBe(6)
  expect(c.unread.get('A').main.unreadCount).toBe(0)
  await c.sync.close()
})
it('does not submit pre-hide presentations on count recovery after visibility returns until a fresh presentation arrives', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter()
  expect(c.unread.get('A').entry?.boundary).toBe(0)
  c.unreadApi.listChannels.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.unread.refresh(); await flush()
  expect(c.unread.get('A').main.unreadCount).toBeNull()
  c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  c.unread.visibility(false)
  c.unread.visibility(true)
  // Valid Channel snapshot recovers counts after return without a fresh presented() call.
  c.unread.activitySnapshot([row()]); await flush()
  expect(c.unread.get('A').entry?.boundary).toBe(0)
  expect(c.unread.get('A').main.unreadCount).toBe(1)
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  // A fresh presentation after return submits the read.
  c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  expect(c.unread.get('A').main).toMatchObject({ position: 1, unreadCount: 0 })
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('retains pre-hide seen evidence for the same visit so a fresh presentation after return bridges the prefix', async () => {
  const c = unreadClient()
  c.history.splice(0, c.history.length, msg(1), msg(2), msg(3))
  c.rows[0] = row({ as_of_seq: 3, read_seq: 0, main_unread_count: 3, unread_count: 3 })
  await c.boot()
  const id = await c.enter()
  const firstMark = deferred<Result<ReadPosition>>()
  c.unreadApi.markRead.mockReturnValueOnce(firstMark.promise)
  // Hold mark 1 in flight, present 2 so it queues, then hide.
  c.unread.presented(id, [1]); await flush()
  c.unread.presented(id, [2]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  c.unread.visibility(false)
  // Mark 1 persists and a fresh snapshot confirms position 1 while hidden.
  firstMark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })); await flush()
  c.unread.activitySnapshot([row({ as_of_seq: 3, read_seq: 1, main_unread_count: 2, unread_count: 2 })]); await flush()
  expect(c.unread.get('A').main).toMatchObject({ position: 1, unreadCount: 2 })
  // Return to the tab: no mark until a fresh presentation arrives.
  c.unread.visibility(true); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  // Presenting 3 bridges over retained seen evidence for 2 and submits mark 3.
  c.unread.presented(id, [3]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1, 3])
  expect(c.unread.get('A').main).toMatchObject({ position: 3, unreadCount: 0 })
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('submits pre-hide seen read in a Channel main visit when returning and presenting only an already-read row', async () => {
  const c = unreadClient()
  c.history.splice(0, c.history.length, msg(1), msg(2), msg(3))
  c.rows[0] = row({ as_of_seq: 3, read_seq: 0, main_unread_count: 3, unread_count: 3 })
  await c.boot()
  const id = await c.enter()
  const firstMark = deferred<Result<ReadPosition>>()
  c.unreadApi.markRead.mockReturnValueOnce(firstMark.promise)
  // Hold mark 1 in flight, present 2 so it queues, then hide.
  c.unread.presented(id, [1]); await flush()
  c.unread.presented(id, [2]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  c.unread.visibility(false)
  // Mark 1 persists and a baseline accepts position 1 while hidden.
  firstMark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })); await flush()
  c.unread.activitySnapshot([row({ as_of_seq: 3, read_seq: 1, main_unread_count: 2, unread_count: 2 })]); await flush()
  expect(c.unread.get('A').main).toMatchObject({ position: 1, unreadCount: 2 })
  // Return to the tab and present only already-read Message 1: queued mark 2 is sent.
  c.unread.visibility(true); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1, 2])
  expect(c.unread.get('A').main).toMatchObject({ position: 2, unreadCount: 1 })
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('submits pre-hide seen read in a Topic visit when returning and presenting only an already-read row', async () => {
  const c = unreadClient()
  c.history.splice(0, c.history.length, msg(1, 'T'), msg(2, 'T'), msg(3, 'T'))
  c.rows[0] = row({ as_of_seq: 3, read_seq: 0, main_unread_count: 0, unread_count: 3 })
  c.summaries.set('T', summary('T', 3, 0, 3))
  await c.boot()
  const id = await c.enter('T')
  const firstMark = deferred<Result<ReadPosition>>()
  c.unreadApi.markRead.mockReturnValueOnce(firstMark.promise)
  // Hold mark 1 in flight, present 2 so it queues, then hide.
  c.unread.presented(id, [1]); await flush()
  c.unread.presented(id, [2]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  c.unread.visibility(false)
  // Mark 1 persists and a Topic baseline accepts position 1 while hidden.
  firstMark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 1 })); await flush()
  c.summaries.set('T', summary('T', 3, 1, 2))
  c.unread.activityRead('A', 'T'); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 1, unreadCount: 2 })
  // Return to the tab and present only already-read Message 1: queued mark 2 is sent.
  c.unread.visibility(true); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1])
  c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([1, 2])
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 2, unreadCount: 1 })
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
async function setupPreHideQueuedMark(topicId: string | null, extraSelf = false) {
  const c = unreadClient()
  c.history.splice(0, c.history.length, msg(1, topicId), msg(2, topicId), msg(3, topicId))
  c.summaries.clear()
  if (topicId === null) {
    c.rows[0] = row({ as_of_seq: 3, read_seq: 1, main_unread_count: 2, unread_count: 2 })
  } else {
    c.rows[0] = row({ as_of_seq: 3, read_seq: 0, main_unread_count: 0, unread_count: 2 })
    c.summaries.set(topicId, summary(topicId, 3, 1, 2))
  }
  await c.boot()
  if (extraSelf) {
    c.event(msg(4, topicId, 'me')); await flush()
  }
  const id = await c.enter(topicId)
  const firstMark = deferred<Result<ReadPosition>>()
  c.unreadApi.markRead.mockReturnValueOnce(firstMark.promise)
  // Enter at position 1, hold mark 2 in flight, present 3 so it queues, then hide.
  c.unread.presented(id, [2]); await flush()
  c.unread.presented(id, [3]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
  c.unread.visibility(false)
  // Mark 2 persists and a baseline accepts position 2 while hidden.
  firstMark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 2 })); await flush()
  if (topicId === null) {
    c.rows[0] = row({ as_of_seq: 3, read_seq: 2, main_unread_count: 1, unread_count: 1 })
    c.unread.activitySnapshot([c.rows[0]]); await flush()
    expect(c.unread.get('A').main).toMatchObject({ position: 2, unreadCount: 1 })
  } else {
    c.summaries.set(topicId, summary(topicId, 3, 2, 1))
    c.unread.activityRead('A', topicId); await flush()
    expect(c.unread.get('A').topics[topicId]).toMatchObject({ position: 2, unreadCount: 1 })
  }
  return { c, id }
}
it.each([['Channel main', null], ['Topic', 'T']] as const)(
  'submits pre-hide seen read in a %s visit when returning and presenting only the entry-boundary row',
  async (_label, topicId) => {
    const { c, id } = await setupPreHideQueuedMark(topicId)
    c.unread.visibility(true); await flush()
    expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
    c.unread.presented(id, [1]); await flush()
    expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2, 3])
    const scope = topicId === null ? c.unread.get('A').main : c.unread.get('A').topics[topicId]
    expect(scope).toMatchObject({ position: 3, unreadCount: 0 })
    await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
  },
)
it.each([['Channel main', null], ['Topic', 'T']] as const)(
  'submits pre-hide seen read in a %s visit when returning and presenting only a self-authored row',
  async (_label, topicId) => {
    const { c, id } = await setupPreHideQueuedMark(topicId, true)
    c.unread.visibility(true); await flush()
    expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
    c.unread.presented(id, [4]); await flush()
    expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2, 3])
    const scope = topicId === null ? c.unread.get('A').main : c.unread.get('A').topics[topicId]
    expect(scope).toMatchObject({ position: 3, unreadCount: 0 })
    await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
  },
)
it.each([['Channel main', null], ['Topic', 'T']] as const)(
  'keeps pre-hide latch in a %s visit when returning with an empty presented list and counts recover',
  async (_label, topicId) => {
    const { c, id } = await setupPreHideQueuedMark(topicId)
    c.unread.visibility(true); await flush()
    c.unread.presented(id, []); await flush()
    expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
    if (topicId === null) {
      c.unreadApi.listChannels.mockResolvedValueOnce(http(503))
      void c.unread.refresh(); await flush()
      expect(c.unread.get('A').main.unreadCount).toBeNull()
      await vi.advanceTimersByTimeAsync(500); await flush()
      expect(c.unread.get('A').main).toMatchObject({ position: 2, unreadCount: 1 })
    } else {
      c.unreadApi.getTopicSummary.mockResolvedValueOnce(http(503))
      c.unread.activityRead('A', topicId); await flush()
      expect(c.unread.get('A').topics[topicId].unreadCount).toBeNull()
      await vi.advanceTimersByTimeAsync(500); await flush()
      expect(c.unread.get('A').topics[topicId]).toMatchObject({ position: 2, unreadCount: 1 })
    }
    expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
    await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
  },
)
it('does not trigger a mark when a Topic visit leaves recovery without a fresh presentation', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter('T')
  c.unreadApi.getTopicSummary.mockResolvedValueOnce(http(503))
  c.unread.activityRead('A', 'T'); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  c.unread.presented(id, [2]); await flush()
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(500); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBe(1)
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  c.unread.presented(id, [2]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
  expect(c.unread.get('A').topics.T.unreadCount).toBe(0)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('requires older projection coverage for first Unread and never marks across a window gap', async () => {
  const c = unreadClient()
  c.topicsApi.listTimeline.mockResolvedValueOnce(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, has_more: true, items: [{ kind: 'message', message: msg(3) }] }))
  await c.boot(); const id = await c.enter()
  expect(c.unread.get('A').entry?.needsOlder).toBe(true)
  c.unread.presented(id, [3]); await flush(); expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await c.topics.loadMain('A'); c.unread.presented(id, [1, 3]); await flush()
  expect(c.unread.get('A').entry?.needsOlder).toBe(false)
  expect(c.unreadApi.markRead).toHaveBeenCalled()
  await c.sync.close()
})
it('Topic history upper coverage excludes live rows beyond a missing projection window', async () => {
  const c = unreadClient(); await c.boot(); const id = await c.enter('T')
  c.event(msg(6, 'T')); c.unread.presented(id, [2, 6]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2])
  expect(c.topics.get('A').topic('T').through).toBe(2)
  c.event(msg(4, 'T')); c.event(msg(5, 'U')); c.unread.presented(id, [4, 6]); await flush()
  expect(c.unreadApi.markRead.mock.calls.map(x => x[1].read_seq)).toEqual([2, 6])
  await c.sync.close()
})
it('several Topic confirmations queue one Organization refetch issued after the final confirmation', async () => {
  const c = unreadClient(); await c.boot()
  const old = deferred<Result<ChannelList>>(), fresh = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
  const n = c.unreadApi.listChannels.mock.calls.length
  await c.present([2], 'T'); await c.present([3], 'U')
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  expect(c.unread.get('A').unreadCount).toBe(3)
  old.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ unread_count: 2 })] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(3)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 2)
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ unread_count: 1 })] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(1)
  expect(c.unread.get('A').topics.T.unreadCount).toBe(0); expect(c.unread.get('A').topics.U.unreadCount).toBe(0)
  await c.sync.close()
})
it('holds the old aggregate live suffix through Topic confirmation until a post-confirmation baseline', async () => {
  const c = unreadClient(); await c.boot(); c.event(msg(4, 'T')); c.event(msg(5, 'U'))
  const mark = deferred<Result<ReadPosition>>(), list = deferred<Result<ChannelList>>()
  c.unreadApi.markRead.mockReturnValueOnce(mark.promise); c.unreadApi.listChannels.mockReturnValueOnce(list.promise)
  await c.present([2, 4], 'T'); expect(c.unread.get('A').unreadCount).toBe(5)
  mark.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 4 })); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBe(0); expect(c.unread.get('A').unreadCount).toBe(5)
  c.event(msg(6, 'T')); expect(c.unread.get('A').unreadCount).toBe(6)
  list.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 5, unread_count: 3 })] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(4)
  await c.sync.close()
})
it('C8 resets positions and counts and automatically bootstraps the restored history generation', async () => {
  const c = unreadClient(); await c.boot(); await c.present([1])
  c.rows[0] = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 0, read_seq: 0, main_unread_count: 0, unread_count: 0 })
  c.topicsApi.listTimeline.mockResolvedValue(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 0, observed_seq: 0, has_more: false, items: [] }))
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(500); c.handlers.at(-1)!.onReady(); await flush()
  c.handlers.at(-1)!.onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 0 }); await flush()
  expect(c.unread.get('A').main.position).toBe(0); expect(c.unread.get('A').unreadCount).toBe(0)
  c.event(msg(1)); expect(c.unread.get('A').main.unreadCount).toBe(1)
  await c.present([1]); expect(c.unreadApi.markRead).toHaveBeenCalledTimes(2)
  await c.sync.close()
})
it('re-grant replaces old Topic positions with a fresh access baseline automatically', async () => {
  const c = unreadClient(); await c.boot(); await c.present([2], 'T')
  await c.sync.channelUnavailable('A')
  const fresh = deferred<Result<TopicSummaryResponse>>()
  c.unreadApi.getTopicSummary.mockReturnValue(fresh.promise)
  c.rows[0] = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 10, read_seq: 10, main_unread_count: 0, unread_count: 0 })
  await c.sync.watch('A'); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 10, observed_seq: 10, topic: summary('T', 10, 10, 0) })); await flush()
  expect(c.unread.get('A').topics.T.position).toBe(10); expect(c.unread.get('A').topics.T.unreadCount).toBe(0)
  await c.sync.close()
})
it.each([404, 503])('Topic summary %s stops its target or retries with a current-generation baseline', async status => {
  const c = unreadClient(); await c.boot()
  c.unreadApi.getTopicSummary.mockClear(); c.unreadApi.getTopicSummary.mockResolvedValueOnce(http(status, 'channel not found'))
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  if (status === 404) {
    expect(c.unread.get('A').stopped).toBe(true)
    const n = c.unreadApi.getTopicSummary.mock.calls.length
    await vi.advanceTimersByTimeAsync(3000); expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(n)
  } else {
    expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
    const n = c.unreadApi.getTopicSummary.mock.calls.length
    await vi.advanceTimersByTimeAsync(500); expect(c.unreadApi.getTopicSummary.mock.calls.length).toBeGreaterThan(n)
    expect(c.unread.get('A').topics.T.unreadCount).toBe(1)
  }
  await c.sync.close()
})
it.each([
  { failure: 'network', result: { ok: false, kind: 'network' } as Result<ChannelList> },
  { failure: '5xx', result: http(503) },
])('retries initial Channel-list $failure failures without a watched Channel and resolves discovered counts', async ({ result }) => {
  const c = unreadClient()
  c.unreadApi.listChannels.mockResolvedValueOnce(result).mockResolvedValueOnce(result)
  await c.sync.start(); await flush()
  c.handlers[0].onReady(); await flush()
  expect(c.sync.get().channels).toEqual({})
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(2)
  expect(c.unread.get('A').unreadCount).toBeNull()
  await vi.advanceTimersByTimeAsync(999)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(3)
  expect(c.unread.get('A')).toMatchObject({ asOfSeq: 3, unreadCount: 3, main: { position: 0, unreadCount: 1 } })
  expect(c.sync.get().channels).toEqual({})
  await c.sync.close()
})
it('channel list 503 waits at least Retry-After before refetch', async () => {
  const c = unreadClient()
  try {
    await c.boot()
    const { listChannels } = c.unreadApi
    listChannels.mockClear()
    listChannels.mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 5000 })
    await c.unread.refresh()
    expect(c.unread.get('A').unreadCount).toBeNull()

    await vi.advanceTimersByTimeAsync(4999)
    expect(listChannels).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(listChannels).toHaveBeenCalledTimes(2)
    expect(c.unread.get('A').unreadCount).toBe(3)
  } finally { await c.sync.close() }
})
it('channel list 503 retry is not bypassed by a refresh queued during the failed request', async () => {
  const c = unreadClient()
  try {
    await c.boot()
    const { listChannels } = c.unreadApi
    const failed = deferred<Result<ChannelList>>()
    listChannels.mockClear()
    listChannels.mockReturnValueOnce(failed.promise)
    const pending = c.unread.refresh()
    await flush()
    expect(listChannels).toHaveBeenCalledOnce()
    c.rows.push(row({ id: 'B' }))
    await c.sync.watch('B')
    await flush()
    const onChange = vi.fn()
    c.unread.subscribe(onChange, 'B')
    failed.resolve({ ok: false, kind: 'network', retryAfterMs: 5000 })
    await pending

    expect(c.unread.get('B')).toMatchObject({ error: true, unreadCount: null })
    expect(onChange).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(4999)
    expect(listChannels).toHaveBeenCalledOnce()
    expect(c.unread.get('A').unreadCount).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(listChannels).toHaveBeenCalledTimes(2)
    expect(c.unread.get('A').unreadCount).toBe(3)
    expect(c.unread.get('B').unreadCount).toBe(3)
  } finally { await c.sync.close() }
})
it('queued list waits for Retry-After after a Channel fence', async () => {
  const c = unreadClient()
  try {
    await c.boot()
    const visit = await c.enter()
    const { listChannels } = c.unreadApi
    const failed = deferred<Result<ChannelList>>()
    listChannels.mockClear()
    listChannels.mockReturnValueOnce(failed.promise)
    const pending = c.unread.refresh()
    await flush()
    expect(listChannels).toHaveBeenCalledOnce()
    const before = c.unread.get('A').generation
    c.unread.leave(visit)
    expect(c.unread.get('A').generation).not.toBe(before)
    await c.unread.refresh()
    failed.resolve({ ok: false, kind: 'network', retryAfterMs: 5000 })
    await pending

    await vi.advanceTimersByTimeAsync(4999)
    expect(listChannels).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(listChannels).toHaveBeenCalledTimes(2)
    expect(c.unread.get('A').unreadCount).toBe(3)
  } finally { await c.sync.close() }
})
it('queued discovery reports missing baselines during a 503', async () => {
  const c = unreadClient()
  try {
    const { listChannels } = c.unreadApi
    const failed = deferred<Result<ChannelList>>()
    listChannels.mockReturnValueOnce(failed.promise)
    await c.sync.start()
    await flush()
    expect(listChannels).toHaveBeenCalledOnce()
    expect(c.unread.get('A').generation).toBeNull()
    await c.sync.watch('A')
    await flush()
    const onChange = vi.fn(() => {
      if (c.unread.get('A').error) void c.unread.refresh()
    })
    c.unread.subscribe(onChange, 'A')
    failed.resolve({ ok: false, kind: 'network', retryAfterMs: 5000 })
    await flush()

    expect(c.unread.get('A')).toMatchObject({ error: true, unreadCount: null })
    expect(onChange).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(4999)
    expect(listChannels).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(listChannels).toHaveBeenCalledTimes(2)
    expect(c.unread.get('A')).toMatchObject({ error: false, unreadCount: 3 })
  } finally { await c.sync.close() }
})
it('Channel-list network failures retry once per backoff and close cancels their timers', async () => {
  const c = unreadClient(); await c.boot()
  c.unreadApi.listChannels.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await c.unread.refresh(); expect(c.unread.get('A').unreadCount).toBeNull()
  const n = c.unreadApi.listChannels.mock.calls.length
  await vi.advanceTimersByTimeAsync(499); expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n)
  await vi.advanceTimersByTimeAsync(1); expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  expect(c.unread.get('A').unreadCount).toBe(3)
  c.unreadApi.listChannels.mockResolvedValueOnce({ ok: false, kind: 'network' }); await c.unread.refresh(); await c.sync.close()
  expect(vi.getTimerCount()).toBe(0)
})
it.each(['navigation', 'unwatch'] as const)('fences Channel-list failures and retries after %s', async reason => {
  const c = unreadClient(); await c.boot(); await c.enter()
  const list = deferred<Result<ChannelList>>(); c.unreadApi.listChannels.mockReturnValueOnce(list.promise)
  const pending = c.unread.refresh(); await flush()
  if (reason === 'navigation') c.unread.leave(); else await c.sync.unwatch('A')
  const retained = c.unread.get('A'), n = c.unreadApi.listChannels.mock.calls.length
  expect(retained.unreadCount).toBe(3)
  list.resolve({ ok: false, kind: 'network' }); await pending
  expect(c.unread.get('A')).toEqual(retained)
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n)
  expect(c.unread.get('A')).toEqual(retained)
  await c.sync.close()
})
it('retries a failed Channel list only for unaffected Channel generations', async () => {
  const c = unreadClient(); c.rows.push(row({ id: 'B' })); await c.boot(); await c.sync.watch('B'); await flush()
  const list = deferred<Result<ChannelList>>(); c.unreadApi.listChannels.mockReturnValueOnce(list.promise)
  const pending = c.unread.refresh(); await flush(); await c.sync.unwatch('A')
  const retained = c.unread.get('A'), n = c.unreadApi.listChannels.mock.calls.length
  list.resolve({ ok: false, kind: 'network' }); await pending
  expect(c.unread.get('A')).toEqual(retained); expect(c.unread.get('B').unreadCount).toBeNull()
  c.rows[0] = row({ as_of_seq: 30, unread_count: 30 })
  c.unreadApi.listChannels.mockResolvedValueOnce({ ok: false, kind: 'network' })
  await vi.advanceTimersByTimeAsync(500)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  expect(c.unread.get('A')).toEqual(retained); expect(c.unread.get('B').unreadCount).toBeNull()
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 2)
  expect(c.unread.get('A')).toEqual(retained); expect(c.unread.get('B').unreadCount).toBe(3)
  await c.sync.close()
})
it('rechecks Channel generation eligibility before a scheduled list retry', async () => {
  const c = unreadClient(); await c.boot()
  c.unreadApi.listChannels.mockResolvedValueOnce({ ok: false, kind: 'network' }); await c.unread.refresh()
  const n = c.unreadApi.listChannels.mock.calls.length
  await c.sync.unwatch('A')
  await vi.advanceTimersByTimeAsync(500)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n)
  await c.sync.close()
})
it('visibility change cancels an already queued mark retry and fences its old row visit', async () => {
  const c = unreadClient(); await c.boot(); c.unreadApi.markRead.mockResolvedValueOnce({ ok: false, kind: 'network' })
  const id = await c.present([1]); c.unread.visibility(false)
  await vi.advanceTimersByTimeAsync(2000); expect(c.unreadApi.markRead).toHaveBeenCalledTimes(1)
  c.unread.visibility(true); c.unread.presented(id, [1]); await flush()
  expect(c.unreadApi.markRead).toHaveBeenCalledTimes(2)
  await c.sync.close()
})
it('C9 cancels the last Channel list retry and explicit selection starts a fresh baseline', async () => {
  const c = unreadClient(); await c.boot()
  c.unreadApi.listChannels.mockResolvedValueOnce({ ok: false, kind: 'network' }); await c.unread.refresh()
  const n = c.unreadApi.listChannels.mock.calls.length
  await c.sync.channelUnavailable('A'); expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(3000); expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n)
  await c.sync.watch('A'); await flush(); expect(c.unread.get('A').unreadCount).toBe(3)
  expect(c.unreadApi.listChannels.mock.calls.length).toBeGreaterThan(n)
  await c.sync.close()
})
it('reconnect makes no automatic Unread requests when every known Channel is C9 stopped until selection', async () => {
  const c = unreadClient(); c.rows.push(row({ id: 'B' })); await c.boot(); await c.sync.watch('B'); await flush()
  await c.sync.channelUnavailable('A'); await c.sync.channelUnavailable('B')
  const lists = c.unreadApi.listChannels.mock.calls.length, summaries = c.unreadApi.getTopicSummary.mock.calls.length
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  await vi.advanceTimersByTimeAsync(2000)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(lists)
  expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(summaries)
  expect(c.unread.get('A').stopped).toBe(true); expect(c.unread.get('B').stopped).toBe(true)
  await c.sync.watch('A'); await flush()
  expect(c.unreadApi.listChannels.mock.calls.length).toBeGreaterThan(lists)
  expect(c.unread.get('A').unreadCount).toBe(3); expect(c.unread.get('B').stopped).toBe(true)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('a failed Topic count stays unresolved during live events until its retry succeeds', async () => {
  const c = unreadClient(); await c.boot(); c.unreadApi.getTopicSummary.mockResolvedValueOnce({ ok: false, kind: 'network' })
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  c.event(msg(4, 'T')); await flush(); expect(c.unread.get('A').topics.T.unreadCount).toBeNull()
  const fresh = deferred<Result<TopicSummaryResponse>>(); c.unreadApi.getTopicSummary.mockReturnValueOnce(fresh.promise)
  const id = await c.enter('T'); c.unread.presented(id, [2, 4]); await flush()
  expect(c.unread.get('A').topics.T.unreadCount).toBeNull(); expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  fresh.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, observed_seq: 4, topic: summary('T', 4, 0, 2) })); await flush()
  expect(c.unreadApi.markRead).toHaveBeenCalledExactlyOnceWith({ channel: 'A', topicId: 'T' }, { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: 4 })
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 4, unreadCount: 0 })
  await c.sync.close()
})
it('stale Channel and Topic denials cannot stop a fresh selected target', async () => {
  const c = unreadClient(); await c.boot()
  const d = deferred<Result<ReadPosition>>(); c.unreadApi.markRead.mockReturnValueOnce(d.promise)
  await c.present([1]); const fresh = await c.enter('T')
  d.resolve(http(404, 'channel not found')); await flush()
  expect(c.unread.get('A').stopped).toBe(false)
  c.unread.presented(fresh, [2]); await flush(); expect(c.unread.get('A').topics.T.position).toBe(2)
  await c.sync.close()
})
it('a same-session late Organization denial affects only its old Organization and Account replacement ignores it', async () => {
  for (const replacement of [false, true]) {
    const a = unreadClient(), b = unreadClient(); await a.boot(); await b.boot()
    const d = deferred<Result<ReadPosition>>(); a.unreadApi.markRead.mockReturnValueOnce(d.promise); await a.present([1])
    if (replacement) await a.sync.replaceSession('next'); else a.unread.leave()
    d.resolve(http(404, 'organization_unavailable')); await flush()
    expect(a.sync.get().organization).toBe(replacement ? 'available' : 'unavailable')
    expect(b.sync.get().organization).toBe('available')
    await a.sync.close(); await b.sync.close()
  }
})
it('leaving cancels pending timeout authority without scheduling a stale retry', async () => {
  const c = unreadClient(); await c.boot()
  const d = deferred<Result<ReadPosition>>(); c.unreadApi.markRead.mockReturnValueOnce(d.promise)
  await c.present([1]); c.unread.leave(); await flush()
  expect(vi.getTimerCount()).toBe(0)
  d.resolve(http(404, 'channel not found')); await flush()
  expect(c.unread.get('A').stopped).toBe(false); expect(vi.getTimerCount()).toBe(0)
  await c.sync.close()
})
it('adopts an already-running Topic composition without another socket or subscription', async () => {
  const c = unreadClient(); await c.boot()
  const n = c.handlers.length
  const adopted = createUnreadSync({ selfId: 'me', unreadApi: c.unreadApi }, { sync: c.sync, topics: c.topics })
  await flush(); expect(adopted.unread.get('A').unreadCount).toBe(3)
  expect(c.handlers).toHaveLength(n)
  c.event(msg(4)); expect(adopted.unread.get('A').main.unreadCount).toBe(2)
  await adopted.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('refetches counts after bootstrap covers history newer than the initial Channel-list snapshot', async () => {
  const c = unreadClient(), projection = deferred<Result<TimelinePage>>(), counts = deferred<Result<ChannelList>>()
  c.rows[0] = row({ as_of_seq: 1, main_unread_count: 1, unread_count: 1 })
  c.topicsApi.listTimeline.mockReturnValueOnce(projection.promise)
  await c.sync.start(); c.handlers[0].onReady(); void c.sync.watch('A'); await flush()
  expect(c.unread.get('A').unreadCount).toBe(1)
  const n = c.unreadApi.listChannels.mock.calls.length
  c.unreadApi.listChannels.mockReturnValueOnce(counts.promise)
  projection.resolve(ok({ authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, has_more: false, items: [{ kind: 'message', message: msg(1) },
    { kind: 'topic', topic: summary('T', 2) }, { kind: 'topic', topic: summary('U', 3) }] })); await flush()
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(n + 1)
  expect(c.unread.get('A').unreadCount).toBeNull()
  counts.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row()] })); await flush()
  expect(c.unread.get('A').unreadCount).toBe(3)
  await c.sync.close()
})

it('an authoritative regrant baseline updates the badge without reviving a C9 Channel', async () => {
  const c = unreadClient(); await c.boot()
  await c.sync.channelUnavailable('A')
  c.unread.activityAccess('A')
  c.unread.activitySnapshot([row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 8, read_seq: 7, unread_count: 1, main_unread_count: 1 })])
  expect(c.unread.get('A').unreadCount).toBe(1)
  expect(c.sync.get().channels.A.state).toBe('unavailable')
  await c.sync.close()
})

it('periodic access reconciliation replaces unwatched baselines even when the new W and read position are lower', async () => {
  const c = unreadClient(); await c.boot(); await c.sync.unwatch('A')
  c.unread.activitySnapshot([row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 100, read_seq: 90, main_unread_count: 2, unread_count: 5 })])
  const generation = c.unread.get('A').generation
  c.unread.activityReconcile()
  c.unread.activitySnapshot([row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 2, read_seq: 2, main_unread_count: 0, unread_count: 0 })])
  expect(c.unread.get('A')).toMatchObject({ asOfSeq: 2, unreadCount: 0 })
  expect(c.unread.get('A').generation).not.toBe(generation)
  await c.sync.close()
})

it('refetches baseline W100 for Message90 mutations v101', async () => {
  for (const change of ['delete', 'remove mention', 'add mention'] as const) {
    const c = unreadClient()
    const mentions = change === 'add mention' ? [] : [{ member_id: 'me', name: 'Me' }]
    await c.boot()
    c.event({ ...msg(90), mentions }); await flush()
    c.rows[0] = row({ as_of_seq: 100, main_unread_count: 1, unread_count: 1,
      main_mention_unread_count: mentions.length, mention_unread_count: mentions.length })
    await c.unread.refresh()
    expect(c.unread.get('A').main.mentionUnreadCount).toBe(mentions.length)
    const pending = deferred<Result<ChannelList>>()
    c.unreadApi.listChannels.mockReturnValueOnce(pending.promise)
    const calls = c.unreadApi.listChannels.mock.calls.length
    const message = { ...msg(90), version: 101, deleted: change === 'delete',
      mentions: change === 'add mention' ? [{ member_id: 'me', name: 'Me' }] : [] }
    c.handlers.at(-1)!.onEvent({ type: 'message', seq: 101, kind: change === 'delete' ? 'delete' : 'edit', message })
    await flush()
    expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(calls + 1)
    expect(c.unread.get('A').main.unreadCount).toBeNull()
    expect(c.unread.get('A').main.mentionUnreadCount).toBeNull()
    expect(scopeCount({ asOfSeq: 100, readSeq: 0, count: 1, mentionCount: mentions.length }, 0, [message], main, 'me')).toBeNull()
    pending.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 101, unread_count: change === 'delete' ? 0 : 1,
      main_unread_count: change === 'delete' ? 0 : 1, mention_unread_count: change === 'add mention' ? 1 : 0,
      main_mention_unread_count: change === 'add mention' ? 1 : 0 })] }))
    await flush()
    expect(c.unread.get('A').main.unreadCount).toBe(change === 'delete' ? 0 : 1)
    expect(c.unread.get('A').main.mentionUnreadCount).toBe(change === 'add mention' ? 1 : 0)
    await c.sync.close()
  }
})

it.each([
  { wasRead: false, mentioned: false }, { wasRead: false, mentioned: true },
  { wasRead: true, mentioned: false }, { wasRead: true, mentioned: true },
])('refetches Unread and Mention unread after Edit and Delete (read=$wasRead, mention=$mentioned)', async ({ wasRead, mentioned }) => {
  const c = unreadClient()
  const message = { ...msg(1), mentions: mentioned ? [{ member_id: 'me', name: 'Member' }] : [] }
  const unread = Number(!wasRead), mentions = Number(!wasRead && mentioned), read_seq = Number(wasRead)
  const baseline = (as_of_seq: number, unread: number, mentions: number) => row({
    as_of_seq, read_seq, unread_count: unread, main_unread_count: unread,
    mention_unread_count: mentions, main_mention_unread_count: mentions,
  })
  c.history[0] = message
  c.rows[0] = baseline(3, unread, mentions)
  await c.boot()
  try {
    const expected = (unreadCount: number | null, mentionUnreadCount: number | null) => ({
      position: read_seq, unreadCount, mentionUnreadCount,
    })
    expect(c.unread.get('A').main).toMatchObject(expected(unread, mentions))
    const edited = { ...message, version: 4, body: 'edited', edited_at: '2026-01-02T00:00:00Z' }
    c.rows[0] = baseline(4, unread, mentions)
    c.handlers[0].onEvent({ type: 'message', kind: 'edit', seq: 4, message: edited })
    expect(c.unread.get('A').main).toMatchObject(expected(null, null))
    await flush()
    expect(c.unread.get('A').main).toMatchObject(expected(unread, mentions))

    c.rows[0] = baseline(5, 0, 0)
    c.handlers[0].onEvent({ type: 'message', kind: 'delete', seq: 5, message: { ...edited, version: 5, deleted: true } })
    expect(c.unread.get('A').main).toMatchObject(expected(null, null))
    await flush()
    expect(c.unread.get('A').main).toMatchObject(expected(0, 0))
  } finally { await c.sync.close() }
})
