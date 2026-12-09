import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelList, Message, Result, TopicSummaryResponse } from './api'
import { chooseBaseline, chooseChannelBaseline, scopeCount } from './unread-counts'
import { deferred, flush, msg, ok, row, summary, unreadClient } from './unread-test-helpers'
import { retentionClient } from './unread-retention-test-helpers'
import { moveEvent } from './protocol-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())
const mentioned = (seq: number, topic: string | null = null, sender = 'other', channel = 'A'): Message => ({
  ...msg(seq, topic, sender, channel), body: '@{member:me} @{member:me}', mentions: [{ member_id: 'me', name: 'Reader' }],
})
function client() {
  const c = unreadClient()
  c.history.splice(0, 3, mentioned(1), mentioned(2, 'T'), mentioned(3, 'U'))
  c.rows[0] = row({ main_mention_unread_count: 1, mention_unread_count: 3 })
  for (const [id, seq] of [['T', 2], ['U', 3]] as const) c.summaries.set(id, { ...summary(id, seq), mention_unread_count: 1, latest_message: mentioned(seq, id) })
  return c
}
it.each(['before', 'after'])('Mention REST/event overlap %s the baseline deduplicates replay ACK and history', async order => {
  const c = client(); await c.boot()
  const event = mentioned(4)
  const baseline = row({ as_of_seq: 4, main_unread_count: 2, unread_count: 4, main_mention_unread_count: 2, mention_unread_count: 4 })
  if (order === 'before') c.event(event)
  c.rows[0] = baseline; await c.unread.refresh()
  if (order === 'after') c.event(event)
  c.event(event); await c.sync.settleHistory('A', [event]); c.event(mentioned(5, null, 'me'))
  c.event({ ...mentioned(6), mentions: [] }); await flush()
  expect(c.unread.get('A')).toMatchObject({ mentionUnreadCount: 4, main: { position: 0, unreadCount: 3, mentionUnreadCount: 2 } })
  c.event(mentioned(7)); c.event(mentioned(7)); await flush()
  expect(c.unread.get('A').mentionUnreadCount).toBe(5)
  await c.sync.close(); expect(vi.getTimerCount()).toBe(0)
})
it('Mention suffix requires both watermark and position and deduplicates only within its Channel', () => {
  const base = { asOfSeq: 3, readSeq: 3, count: 0, mentionCount: 0 }
  const records = [mentioned(3), mentioned(4), mentioned(4), mentioned(5), mentioned(6, 'T'), mentioned(7, null, 'me'), mentioned(8, null, 'other', 'B'), { ...mentioned(9), mentions: [] }]
  expect(scopeCount(base, 4, records, { channel: 'A', topicId: null }, 'me', true)).toBe(1)
  expect(scopeCount(base, 0, records, { channel: 'A', topicId: null }, 'me', true)).toBe(2)
  expect(scopeCount(base, 0, records, { channel: 'B', topicId: null }, 'me', true)).toBe(1)
})
it('Mention baselines select W then position and minimize every equal-baseline count independently', () => {
  const old = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 10, read_seq: 3, unread_count: 10, main_unread_count: 4, mention_unread_count: 7, main_mention_unread_count: 3 })
  expect(chooseChannelBaseline(old, { ...old, as_of_seq: 9, read_seq: 8, mention_unread_count: 1 })).toBe(old)
  expect(chooseChannelBaseline(old, { ...old, read_seq: 2, mention_unread_count: 1 })).toBe(old)
  expect(chooseChannelBaseline(old, { ...old, unread_count: 9, main_unread_count: 5, mention_unread_count: 8, main_mention_unread_count: 2 }))
    .toMatchObject({ unread_count: 9, main_unread_count: 4, mention_unread_count: 7, main_mention_unread_count: 2 })
  expect(chooseChannelBaseline(old, { ...old, unread_count: 11, main_unread_count: 3, mention_unread_count: 6, main_mention_unread_count: 4 }))
    .toMatchObject({ unread_count: 10, main_unread_count: 3, mention_unread_count: 6, main_mention_unread_count: 3 })
  const b = { asOfSeq: 10, readSeq: 3, count: 4, mentionCount: 3 }
  expect(chooseBaseline(b, { ...b, count: 5, mentionCount: 2 })).toEqual({ ...b, mentionCount: 2 })
  expect(chooseBaseline(b, { ...b, count: 2, mentionCount: 4 })).toEqual({ ...b, count: 2 })
  expect(chooseBaseline(b, { ...b, asOfSeq: 9, mentionCount: 0 })).toBe(b)
  expect(chooseBaseline(b, { ...b, readSeq: 2, mentionCount: 0 })).toBe(b)
})
it('Mention production refresh retains the live suffix after stale and equal baselines in either order', async () => {
  for (const reverse of [false, true]) {
    const c = client(); await c.boot(); c.event(mentioned(8))
    const fresh = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 7, read_seq: 1, unread_count: 6, main_unread_count: 4, mention_unread_count: 4, main_mention_unread_count: 2 })
    const stale = { ...fresh, as_of_seq: 6, mention_unread_count: 5, main_mention_unread_count: 3 }
    for (const r of reverse ? [fresh, stale] : [stale, fresh]) { c.rows[0] = r; await c.unread.refresh() }
    c.rows[0] = { ...fresh, unread_count: 5, main_unread_count: 3, mention_unread_count: 5, main_mention_unread_count: 1 }; await c.unread.refresh()
    expect(c.unread.get('A')).toMatchObject({ mentionUnreadCount: 5, main: { mentionUnreadCount: 2 } })
    // Aggregate and main minima are independent; the live suffix is reapplied to each selected scope.
    await c.sync.close()
  }
})
it('Mention Topic marks preserve independent positions and refetch the aggregate after confirmation', async () => {
  const c = client(); await c.boot()
  const aggregate = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(aggregate.promise)
  await c.present([2], 'T')
  expect(c.unread.get('A')).toMatchObject({ mentionUnreadCount: 3, main: { position: 0, mentionUnreadCount: 1 }, topics: { T: { position: 2, mentionUnreadCount: 0 }, U: { position: 0, mentionUnreadCount: 1 } } })
  aggregate.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ mention_unread_count: 2, main_mention_unread_count: 1, unread_count: 2 })] })); await flush()
  expect(c.unread.get('A').mentionUnreadCount).toBe(2)
  await c.present([1])
  expect(c.unread.get('A')).toMatchObject({ main: { position: 1, mentionUnreadCount: 0 }, topics: { T: { position: 2, mentionUnreadCount: 0 }, U: { position: 0, mentionUnreadCount: 1 } } })
  await c.sync.close()
})
it('Mention reconnect refetches another device positions by max and rejects old replay', async () => {
  const c = client(); await c.boot(); c.event(mentioned(4))
  c.rows[0] = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 4, read_seq: 4, unread_count: 0, main_unread_count: 0 })
  for (const id of ['T', 'U']) c.summaries.set(id, { ...summary(id, 4, 4, 0), mention_unread_count: 0 })
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  c.event(mentioned(4)); c.event(mentioned(2, 'T')); await flush()
  expect(c.unread.get('A')).toMatchObject({ mentionUnreadCount: 0, main: { position: 4, mentionUnreadCount: 0 }, topics: { T: { position: 4, mentionUnreadCount: 0 } } })
  await c.sync.close()
})
it('Move refetches Unread and Mention unread at a covering watermark and preserves read positions', async () => {
  const c = client()
  const destination = { ...summary('T', 2, 2, 0), message_count: 1, latest_message: mentioned(2, 'T') }
  c.summaries.set('T', destination)
  c.rows[0] = row({ unread_count: 2, mention_unread_count: 2, main_mention_unread_count: 1 })
  await c.boot(); await c.enter('T')
  expect(c.unread.get('A')).toMatchObject({ unreadCount: 2, mentionUnreadCount: 2, topics: { T: { position: 2 } } })

  const event = { ...moveEvent(4, 'id1'), destination_topic_id: 'T' }
  const history_generation = event.history_generation
  const stale = deferred<Result<ChannelList>>(), fresh = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)
  const pending = c.unread.refresh(); await flush()
  const topic = { ...destination, first_seq: 1, message_count: 2 }
  c.unreadApi.getTopicSummary.mockResolvedValue(ok({ history_generation, as_of_seq: 4, observed_seq: 4, topic }))
  c.topicsApi.listTimeline.mockResolvedValue(ok({ authors: { identities: [] }, history_generation, as_of_seq: 4, observed_seq: 4, has_more: false, items: [{ kind: 'topic', topic }] }))
  c.topicsApi.listTopicMessages.mockResolvedValue(ok({ history_generation, as_of_seq: 4, observed_seq: 4, has_more: false, messages: [{ ...mentioned(1, 'T'), version: 4 }, mentioned(2, 'T')] }))
  c.handlers[0].onEvent(event)
  expect(c.unread.get('A')).toMatchObject({ unreadCount: null, mentionUnreadCount: null })
  stale.resolve(ok({ history_generation, channels: c.rows })); await pending; await flush()
  expect(c.unread.get('A')).toMatchObject({ unreadCount: null, mentionUnreadCount: null })
  fresh.resolve(ok({ history_generation, channels: [row({ as_of_seq: 4, main_unread_count: 0, unread_count: 1, mention_unread_count: 1 })] })); await flush()
  expect(c.unread.get('A')).toMatchObject({ unreadCount: 1, mentionUnreadCount: 1, main: { position: 0, unreadCount: 0, mentionUnreadCount: 0 }, topics: { T: { position: 2, unreadCount: 0, mentionUnreadCount: 0 } } })
  await c.sync.close()
})
it('a Move can revive a held empty Topic without resetting its Unread or Mention read position', async () => {
  const c = client()
  const history_generation = mentioned(2, 'T').history_generation
  const source = { ...summary('T', 2, 1), mention_unread_count: 1, latest_message: mentioned(2, 'T') }
  c.summaries.set('T', source)
  await c.boot(); await c.enter('T')
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 1, unreadCount: 1, mentionUnreadCount: 1 })

  const absent = { ok: false as const, kind: 'http' as const, status: 404, error: 'topic_not_found' }
  c.unreadApi.getTopicSummary.mockResolvedValue(absent)
  c.topicsApi.listTopicMessages.mockResolvedValue(absent)
  c.topicsApi.listTimeline.mockResolvedValue(ok({ authors: { identities: [] }, history_generation, as_of_seq: 4, observed_seq: 4, has_more: false, items: [] }))
  c.rows[0] = row({ as_of_seq: 4 })
  c.handlers[0].onEvent({ ...moveEvent(4, 'id2'), source_topic_id: 'T', destination_topic_id: 'U' }); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 1, stopped: true, unreadCount: null, mentionUnreadCount: null })

  const revived = { ...source, latest_message: { ...mentioned(2, 'T'), version: 5 } }
  c.unreadApi.getTopicSummary.mockResolvedValue(ok({ history_generation, as_of_seq: 5, observed_seq: 5, topic: revived }))
  c.topicsApi.listTopicMessages.mockResolvedValue(ok({ history_generation, as_of_seq: 5, observed_seq: 5, has_more: false, messages: [revived.latest_message] }))
  c.topicsApi.listTimeline.mockResolvedValue(ok({ authors: { identities: [] }, history_generation, as_of_seq: 5, observed_seq: 5, has_more: false, items: [{ kind: 'topic', topic: revived }] }))
  c.rows[0] = row({ as_of_seq: 5 })
  c.handlers[0].onEvent({ ...moveEvent(5, 'id2'), source_topic_id: 'U', destination_topic_id: 'T' }); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ position: 1, stopped: false, unreadCount: 1, mentionUnreadCount: 1 })
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await c.sync.close()
})
it.each(['regrant', 'Session', 'Organization'])('Mention late REST and frames cannot restore counts after %s fencing', async boundary => {
  const c = client(); await c.boot()
  const late = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(late.promise)
  const pending = c.unread.refresh(); await flush()
  const old = c.unread.get('A').generation
  if (boundary === 'regrant') {
    await c.sync.channelUnavailable('A'); c.unread.activityRevoke('A')
    expect(c.unread.get('A').mentionUnreadCount).toBeNull()
    c.unread.activityAccess('A'); c.unread.activitySnapshot([row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 9, read_seq: 9, main_unread_count: 0, unread_count: 0 })])
    expect(c.unread.get('A').generation).not.toBe(old)
  } else if (boundary === 'Session') await c.sync.replaceSession('new-reader')
  else await c.sync.unavailable()
  late.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 100, mention_unread_count: 99, main_mention_unread_count: 99 })] })); await pending
  c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: (mentioned(101)).created_seq, message: mentioned(101) }); await flush()
  expect(c.unread.get('A').mentionUnreadCount).toBe(boundary === 'regrant' ? 0 : null)
  await c.sync.close()
})
it.each(['mention_unread_count', 'main_mention_unread_count'] as const)('Mention coverage rejects an Unread-only Channel response missing %s', async field => {
  const c = client(); await c.boot()
  const incomplete = { ...row({ as_of_seq: 50 }) }; Reflect.deleteProperty(incomplete, field)
  c.unreadApi.listChannels.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [incomplete] }))
  await c.unread.refresh()
  expect(c.unread.get('A')).toMatchObject({ asOfSeq: 3, mentionUnreadCount: null, error: true })
  const calls = c.unreadApi.listChannels.mock.calls.length
  await vi.advanceTimersByTimeAsync(500)
  expect(c.unreadApi.listChannels).toHaveBeenCalledTimes(calls + 1)
  expect(c.unread.get('A').mentionUnreadCount).toBe(3)
  await c.sync.close()
})
it('Mention coverage rejects an Unread-only Topic response and recovers both fields', async () => {
  const c = client(); await c.boot()
  const t = { ...summary('T', 5, 5, 0) }; Reflect.deleteProperty(t, 'mention_unread_count')
  c.unreadApi.getTopicSummary.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 5, observed_seq: 5, topic: t }))
  c.handlers[0].onClose(1006); await vi.advanceTimersByTimeAsync(250); c.handlers.at(-1)!.onReady(); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ mentionUnreadCount: null, error: true })
  await vi.advanceTimersByTimeAsync(500)
  expect(c.unread.get('A').topics.T.mentionUnreadCount).toBe(1)
  await c.sync.close()
})
it('Mention eviction stays unresolved until sufficient baselines and retains no names or bodies', async () => {
  const c = retentionClient(); await c.boot([mentioned(1)])
  const pending = deferred<Result<ChannelList>>()
  c.setList(() => pending.promise)
  c.api.getTopicSummary = () => new Promise<Result<TopicSummaryResponse>>(() => {})
  for (let seq = 2; seq <= 1400; seq++) c.feed([mentioned(seq)])
  await flush()
  expect(c.records.size).toBeLessThanOrEqual(1100)
  expect(c.unread.get('A').mentionUnreadCount).toBeNull()
  for (const record of c.records.values()) expect(record.mentions).toEqual([{ member_id: 'me' }])
  pending.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 1400, main_unread_count: 1400, unread_count: 1400, main_mention_unread_count: 1400, mention_unread_count: 1400 })] })); await flush()
  expect(c.unread.get('A').mentionUnreadCount).toBe(1400)
  c.close(); expect(vi.getTimerCount()).toBe(0)
})

it('Mention Topic projection minima are independent of Unread and never rise on an equal stale response', async () => {
  const c = client(); await c.boot()
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, has_more: true, topics: [{ ...summary('T', 2, 0, 3), mention_unread_count: 0 }] }))
  await c.topics.loadList('A'); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ unreadCount: 1, mentionUnreadCount: 0 })
  c.topicsApi.listTopics.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 3, observed_seq: 3, has_more: false, topics: [{ ...summary('T', 2, 0, 0), mention_unread_count: 1 }] }))
  await c.topics.loadList('A'); await flush()
  expect(c.unread.get('A').topics.T).toMatchObject({ unreadCount: 0, mentionUnreadCount: 0 })
  expect(c.topics.get('A').topics.find(t => t.topicId === 'T')?.baseline?.summary.mention_unread_count).toBe(0)
  await c.sync.close()
})

it('Mention own ACK echo and history settlement never increment counts or move read positions', async () => {
  const ack = mentioned(4, null, 'me')
  const c = unreadClient(async (_channel, body) => { ack.client_message_id = body.client_message_id; return ok(ack) })
  c.rows[0] = row({ main_mention_unread_count: 1, mention_unread_count: 1 })
  await c.boot()
  const composer = c.sync.getTimeline('A')
  composer.setDraft(ack.body!); await composer.submit(); await flush()
  c.event(ack); await c.sync.settleHistory('A', [ack]); c.event(ack); await flush()
  expect(c.sync.get().channels.A.pending).toHaveLength(0)
  expect(c.unread.get('A')).toMatchObject({ mentionUnreadCount: 1, main: { position: 0, mentionUnreadCount: 1 } })
  expect(c.unreadApi.markRead).not.toHaveBeenCalled()
  await c.sync.close()
})

it('Mention access generation rejects a previous generation REST response while the new baseline stays visible', async () => {
  const c = client(); await c.boot()
  const late = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(late.promise)
  const pending = c.unread.refresh(); await flush()
  c.unread.activityAccess('A')
  c.unread.activitySnapshot([row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 9, read_seq: 9, unread_count: 0, main_unread_count: 0 })])
  expect(c.unread.get('A').mentionUnreadCount).toBe(0)
  late.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [row({ as_of_seq: 20, mention_unread_count: 20, main_mention_unread_count: 20 })] })); await pending
  expect(c.unread.get('A')).toMatchObject({ asOfSeq: 9, mentionUnreadCount: 0 })
  await c.sync.close()
})


it('Unread replaces Mention evidence by version for edits and tombstones of the same Message', async () => {
  const c = client(); await c.boot()
  c.event(mentioned(4)); await flush()
  expect(c.unread.get('A').main.mentionUnreadCount).toBe(2)
  c.event({ ...mentioned(4), version: 5, mentions: [] }); await flush()
  expect(c.unread.get('A').main.mentionUnreadCount).toBe(1)
  c.event(mentioned(4)); await flush()
  expect(c.unread.get('A').main.mentionUnreadCount).toBe(1)
  c.event({ ...mentioned(4), version: 6 }); await flush()
  expect(c.unread.get('A').main.mentionUnreadCount).toBe(2)
  const covering = deferred<Result<ChannelList>>()
  c.unreadApi.listChannels.mockReturnValueOnce(covering.promise)
  c.event({ ...mentioned(4), version: 7, deleted: true }); await flush()
  expect(c.unread.get('A').main).toMatchObject({ unreadCount: null, mentionUnreadCount: null })
  covering.resolve(ok({ history_generation: mentioned(4).history_generation, channels: [
    row({ as_of_seq: 7, main_mention_unread_count: 1, mention_unread_count: 3 }),
  ] }))
  await flush()
  expect(c.unread.get('A').main).toMatchObject({ unreadCount: 1, mentionUnreadCount: 1 })
  await c.sync.close()
})

it('a plain create below a retired mutation version floor still enters Unread', async () => {
  const c = client(); await c.boot()
  await c.sync.settleHistory('A', Array.from({ length: 1501 }, (_, i) => ({ ...msg(100 + i), version: 10_000 + i })))
  expect(c.sync.get().channels.A.retiredVersions).toContainEqual({ start: 100, end: 100 })
  c.rows[0] = row({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 1600, read_seq: 1600, main_unread_count: 0, unread_count: 0, main_mention_unread_count: 0, mention_unread_count: 0 })
  await c.unread.refresh()
  c.event(mentioned(1700)); await flush()
  expect(c.sync.get().channels.A.messages).toContainEqual(mentioned(1700))
  expect(c.unread.get('A').main).toMatchObject({ unreadCount: 1, mentionUnreadCount: 1 })
  await c.sync.close()
})
