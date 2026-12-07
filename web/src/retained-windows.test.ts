import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActivity } from './activity'
import * as api from './api'
import type { Channel, ChannelList, Message, Result, TimelinePage, TopicSummaryResponse, UnreadChannel } from './api'
import { dm } from './dm-test-helpers'
import { INACTIVE_CHANNEL_LIMIT, MAIN_MESSAGE_LIMIT } from './protocol-types'
import { createSession } from './session'
import { flush } from './sync-test-helpers'
import { deferred, ok, summary, topicClient } from './topic-test-helpers'
import { channel, fakeNetwork, record, settle } from './adapter-test-helpers.svelte'
import { GEN, GEN_2, channelMsg, pageFor, establishFreshAccess } from './retained-windows-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('retained inactive projection windows (#1183)', () => {
  it('switch-back reuses retained windows without listTimeline and reconciles replay', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: true,
        items: [
          { kind: 'message' as const, message: channelMsg(ch, 8) },
          { kind: 'topic' as const, topic: { ...summary('T', 10, 3), latest_message: channelMsg(ch, 10, 'T') } },
        ],
      })) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(1)
      expect(c.topics.get('A').main.asOfSeq).toBe(10)

      // Switch A -> B -> A while connected.
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)

      await c.sync.unwatch('B')
      await c.sync.watch('A')
      // Before subscribed confirms authorization, retained rows are withheld and no listTimeline fires.
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').main.loading).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])

      // Subscription replays new message after cursor and confirms authorization; retained + replayed rows appear without refetching listTimeline.
      c.topicsApi.getTopicSummary.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        topic: { ...summary('T', 10, 3), latest_message: channelMsg('A', 10, 'T') },
      }))
      const replayed = channelMsg('A', 11)
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 11, message: replayed })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 11 })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topics.get('A').main.asOfSeq).toBe(10)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([8, 10, 11])
      expect(c.topics.hasActivitySummary('A', 'T')).toBe(true)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('LRU eviction keeps MAIN_MESSAGE_LIMIT and INACTIVE_CHANNEL_LIMIT', async () => {
    const c = topicClient()
    try {
      await c.sync.start()
      c.handlers[0].onReady()

      // 1) Eviction by INACTIVE_CHANNEL_LIMIT (5 inactive slots) even when total records < MAIN_MESSAGE_LIMIT.
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 5))) as typeof c.topicsApi.listTimeline)
      const smallChannels = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6']
      for (const ch of smallChannels) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 5 })
        await flush()
        await c.sync.unwatch(ch)
      }
      // Only the 5 most recently unwatched channels (c2..c6) retain asOfSeq after confirmation; c0 and c1 were evicted.
      const callsAfterSmall = c.topicsApi.listTimeline.mock.calls.length
      for (const ch of ['c0', 'c1']) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 5 })
        await flush()
        expect(c.topics.get(ch).main.asOfSeq).toBeUndefined()
        await c.sync.unwatch(ch)
      }
      for (const ch of smallChannels.slice(smallChannels.length - INACTIVE_CHANNEL_LIMIT)) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 5 })
        await flush()
        expect(c.topics.get(ch).main.asOfSeq).toBe(5)
        await c.sync.unwatch(ch)
      }
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsAfterSmall)

      // 2) Eviction by MAIN_MESSAGE_LIMIT (400 records shared across watched + inactive windows).
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 200))) as typeof c.topicsApi.listTimeline)
      for (const ch of ['bigA', 'bigB']) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 200 })
        await flush()
        await c.sync.unwatch(ch)
      }

      // Loading bigC (100) pushes total to 500 > 400 -> evicts LRU inactive bigA (200), keeping bigB (200) + bigC (100) = 300.
      c.topicsApi.listTimeline.mockImplementationOnce((async (ch = 'A') => ok(pageFor(ch, 1, 100))) as typeof c.topicsApi.listTimeline)
      await c.sync.watch('bigC')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigC', caught_up_seq: 100 })
      await flush()
      expect(c.topics.get('bigC').main.asOfSeq).toBe(100)
      await c.sync.unwatch('bigC')

      // bigA was evicted (cold on return); bigB and bigC were retained (warm on return) within the shared cap.
      const callsBeforeVerify = c.topicsApi.listTimeline.mock.calls.length
      let totalHeld = 0
      await c.sync.watch('bigA')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigA', caught_up_seq: 200 })
      await flush()
      expect(c.topics.get('bigA').main.asOfSeq).toBeUndefined()
      totalHeld += c.topics.get('bigA').lines.length
      await c.sync.unwatch('bigA')

      await c.sync.watch('bigB')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigB', caught_up_seq: 200 })
      await flush()
      expect(c.topics.get('bigB').main.asOfSeq).toBe(200)
      expect(c.topics.get('bigB').lines.length).toBe(200)
      totalHeld += c.topics.get('bigB').lines.length
      await c.sync.unwatch('bigB')

      await c.sync.watch('bigC')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigC', caught_up_seq: 100 })
      await flush()
      expect(c.topics.get('bigC').main.asOfSeq).toBe(100)
      expect(c.topics.get('bigC').lines.length).toBe(100)
      totalHeld += c.topics.get('bigC').lines.length
      await c.sync.unwatch('bigC')

      expect(totalHeld).toBeLessThanOrEqual(MAIN_MESSAGE_LIMIT)
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeVerify)
    } finally {
      await c.sync.close()
    }
  })

  it('disconnect purges retained windows and shows none during or after reconnect', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 3))) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 3 })
      await flush()

      // Connection drops while A is inactive and B is watched.
      c.handlers[0].onClose(1006)
      await flush()
      // Active B stays visible during reconnect (docs/ui.md §5), while inactive A is purged.
      expect(c.topics.get('B').main.asOfSeq).toBe(3)
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Switching B -> A while disconnected also drops B and shows no retained rows for A.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('B').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Reconnecting does not restore pre-disconnect retained rows until a fresh authorized read succeeds.
      await vi.advanceTimersByTimeAsync(10_000)
      c.handlers.at(-1)!.onReady()
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('regression: C8 generation change and clamp purge retained windows', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 5))) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 5 })
      await flush()

      // C8 Organization history generation change purges both watched B and inactive retained A.
      const rebootstrapB = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(rebootstrapB.promise)
      c.sync.observeHistoryGeneration(GEN_2)
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()
      rebootstrapB.resolve(ok(pageFor('B', 1, 5, GEN_2)))
      await flush()

      // Re-establish A, switch to B, then return to A and receive a C8 clamp (caught_up_seq < after_seq).
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 5, GEN_2))) as typeof c.topicsApi.listTimeline)
      c.handlers.at(-1)!.onReady()
      await flush()
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      await flush()
      c.handlers.at(-1)!.onEvent({ history_generation: GEN_2, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('A')
      expect(c.topics.get('A').lines).toEqual([])

      // Clamp: caught_up_seq (2) < after_seq (5) purges A and triggers re-bootstrap.
      const rebootstrap = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(rebootstrap.promise)
      c.handlers.at(-1)!.onEvent({ history_generation: GEN_2, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
      rebootstrap.resolve(ok(pageFor('A', 1, 2, GEN_2)))
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(2)
    } finally {
      await c.sync.close()
    }
  })

  it('regression: C9 unavailable Channel is not retained on unwatch and C10 purges inactive retained windows', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 3))) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()

      // C9 on watched A -> unwatching A must NOT retain it.
      c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' })
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      await c.sync.unwatch('A')
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Establish retained inactive B while watching C, then trigger C10 (4003).
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 3 })
      await flush()
      await c.sync.unwatch('B')
      await c.sync.watch('C')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'C', caught_up_seq: 3 })
      await flush()

      c.handlers[0].onClose(4003)
      await flush()
      // C10 keeps watched C frozen (docs/ui.md §5) but purges inactive retained B immediately.
      expect(c.topics.get('C').main.asOfSeq).toBe(3)
      expect(c.topics.get('C').unavailable).toBe(true)
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('B').lines).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('regression: tombstones delivered on return permanently discard body and mentions from retained windows', async () => {
    const c = topicClient()
    try {
      const m2: Message = {
        ...channelMsg('A', 2),
        body: 'secret @{member:00000000-0000-4000-8000-000000000009}',
        mentions: [{ member_id: '00000000-0000-4000-8000-000000000009', name: 'Alice' }],
      }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [{ kind: 'message', message: channelMsg('A', 1) }, { kind: 'message', message: m2 }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await c.sync.unwatch('A')

      // Return to retained A; replay delivers tombstone for m2 at version 3.
      await c.sync.watch('A')
      const tombstone: Message = {
        ...m2,
        version: 3,
        deleted: true,
        body: undefined,
        mentions: undefined,
      }
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 2, message: tombstone })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()

      const row = c.topics.get('A').lines.find(l => l.kind === 'message' && l.message.id === m2.id)
      expect(row).toBeDefined()
      expect(row?.kind === 'message' && row.message.deleted).toBe(true)
      expect(row?.kind === 'message' && row.message.body).toBeUndefined()
      expect(row?.kind === 'message' && row.message.mentions).toBeUndefined()

      // A stale copy at version 2 cannot resurrect the deleted body or mentions.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 2, message: m2 })
      await flush()
      const afterStale = c.topics.get('A').lines.find(l => l.kind === 'message' && l.message.id === m2.id)
      expect(afterStale?.kind === 'message' && afterStale.message.deleted).toBe(true)
      expect(afterStale?.kind === 'message' && afterStale.message.body).toBeUndefined()
      expect(afterStale?.kind === 'message' && afterStale.message.mentions).toBeUndefined()
    } finally {
      await c.sync.close()
    }
  })

  it('issues zero getTopicSummary reads on switch-back when no Topic changed in the gap', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: false,
        items: [
          { kind: 'message' as const, message: channelMsg(ch, 6) },
          { kind: 'topic' as const, topic: { ...summary('T1', 8, 2), latest_message: channelMsg(ch, 8, 'T1') } },
          { kind: 'topic' as const, topic: { ...summary('T2', 9, 3), latest_message: channelMsg(ch, 9, 'T2') } },
          { kind: 'topic' as const, topic: { ...summary('T3', 10, 4), latest_message: channelMsg(ch, 10, 'T3') } },
        ],
      })) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
      await flush()

      // Switch back to A with no Topic changes in the gap (caught_up_seq stays 10).
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(0)
      expect(c.topics.hasActivitySummary('A', 'T1')).toBe(true)
      expect(c.topics.hasActivitySummary('A', 'T2')).toBe(true)
      expect(c.topics.hasActivitySummary('A', 'T3')).toBe(true)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('issues exactly one getTopicSummary read on switch-back when one Topic changed in the gap', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: false,
        items: [
          { kind: 'message' as const, message: channelMsg(ch, 6) },
          { kind: 'topic' as const, topic: { ...summary('T1', 8, 2), latest_message: channelMsg(ch, 8, 'T1') } },
          { kind: 'topic' as const, topic: { ...summary('T2', 9, 3), latest_message: channelMsg(ch, 9, 'T2') } },
          { kind: 'topic' as const, topic: { ...summary('T3', 10, 4), latest_message: channelMsg(ch, 10, 'T3') } },
        ],
      })) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
      await flush()

      c.topicsApi.getTopicSummary.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 11,
        observed_seq: 11,
        topic: { ...summary('T2', 11, 4), latest_message: channelMsg('A', 11, 'T2') },
      }))

      // Return to A: only T2 advanced in the gap (seq 11); T1 and T3 are untouched.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 11, message: channelMsg('A', 11, 'T2') })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 11 })
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(1)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledWith('A', 'T2', expect.anything())
      expect(c.topics.get('A').topics.find(t => t.topicId === 'T2')?.baseline?.summary.message_count).toBe(4)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('shows retained rows immediately before subscribed for a known-ordinary public Channel while withholding private Channels', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', initialRole: 'member', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.pub1 = ok(pageFor('pub1', 1, 3))
      net.timelines.priv1 = ok(pageFor('priv1', 1, 2))
      net.timelines.pub2 = ok(pageFor('pub2', 1, 1))
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [
          channel('pub1', 'general'),
          { ...channel('priv1', 'secret'), visibility: 'private' },
          channel('pub2', 'random'),
        ],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('pub1', 3)
      await settle()
      expect(session.topics.get('pub1').lines).toHaveLength(3)

      // Visit priv1 then pub2 so both pub1 and priv1 are retained inactive.
      session.channels.select('priv1')
      await settle()
      net.subscribed('priv1', 2)
      await settle()
      expect(session.topics.get('priv1').lines).toHaveLength(2)

      session.channels.select('pub2')
      await settle()
      net.subscribed('pub2', 1)
      await settle()

      // Establish fresh non-Guest Role and public Channel list after leaving pub1.
      await establishFreshAccess(net, [
        channel('pub1', 'general'),
        { ...channel('priv1', 'secret'), visibility: 'private' },
        channel('pub2', 'random'),
      ])

      // Switch back to known-ordinary public pub1: retained rows show immediately before subscribed with no loading state.
      session.channels.select('pub1')
      await settle()
      expect(session.topics.get('pub1').main.asOfSeq).toBe(3)
      expect(session.topics.get('pub1').main.loading).toBe(false)
      expect(session.topics.get('pub1').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([1, 2, 3])
      net.subscribed('pub1', 3)
      await settle()

      // Switch back to private priv1: retained rows stay withheld (loading) until subscribed confirms.
      session.channels.select('priv1')
      await settle()
      expect(session.topics.get('priv1').main.asOfSeq).toBeUndefined()
      expect(session.topics.get('priv1').main.loading).toBe(true)
      expect(session.topics.get('priv1').lines).toEqual([])
      net.subscribed('priv1', 2)
      await settle()
      expect(session.topics.get('priv1').main.asOfSeq).toBe(2)
      expect(session.topics.get('priv1').main.loading).toBe(false)
      expect(session.topics.get('priv1').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([1, 2])
    } finally {
      session.close()
    }
  })

  it('withholds retained Topic summaries during warm-return REST bootstrap until subscription confirms', async () => {
    const c = topicClient()
    try {
      // Seed A with an empty main timeline (so sync body cache is empty while cursor=10) and a Topic summary in baselines.
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: false,
        items: [],
      }))
      c.topicsApi.listTopics.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: false,
        topics: [{ ...summary('T_old', 9, 2), latest_message: channelMsg('A', 9, 'T_old') }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()
      await c.topics.loadList('A')
      await flush()
      expect(c.topics.get('A').topics.map(t => t.topicId)).toEqual(['T_old'])
      expect(c.sync.get().channels['A']?.messages).toEqual([])

      // Unwatch A -> retained window is withheld on warm return.
      await c.sync.unwatch('A')

      // Warm return to A: a REST bootstrap arrives with a fresh page omitting T_old BEFORE subscribed confirms.
      c.listMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 12,
        observed_seq: 12,
        has_more: false,
        messages: [channelMsg('A', 12)],
      }))
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 12,
        observed_seq: 12,
        has_more: false,
        items: [{ kind: 'message', message: channelMsg('A', 12) }],
      }))
      await c.sync.watch('A')
      await c.topics.bootstrap('A')
      await flush()

      // Before subscribed confirms, retained summaries (T_old) and rows must stay withheld.
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').main.loading).toBe(true)

      // Once subscribed confirms, the window reveals.
      c.topicsApi.getTopicSummary.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'topic_not_found' })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 12 })
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(12)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([12])
    } finally {
      await c.sync.close()
    }
  })

  it('stalled confirmation retry reloads via authorized read or fails', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 3)))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()
      await c.sync.unwatch('A')

      // 1) Warm return with socket open and stalled confirmation; Retry recovers with fresh authorized page.
      await c.sync.watch('A')
      expect(c.topics.get('A').main.loading).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])

      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 4)))
      expect(await c.topics.loadMain('A')).toBe(true)
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(4)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines).toHaveLength(4)

      // 2) Warm return with stalled confirmation; Retry hitting network failure surfaces retryable error.
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 4 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('A')
      expect(c.topics.get('A').main.loading).toBe(true)

      c.topicsApi.listTimeline.mockResolvedValueOnce({ ok: false, kind: 'network' })
      expect(await c.topics.loadMain('A')).toBe(false)
      await flush()
      expect(c.topics.get('A').main.error).toBe(true)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines).toEqual([])

      // 3) Warm return with stalled confirmation; Retry hitting C9 denial marks Channel unavailable with no retained rows.
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 4)))
      expect(await c.topics.loadMain('A')).toBe(true)
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 4 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('A')
      expect(c.topics.get('A').main.loading).toBe(true)

      c.topicsApi.listTimeline.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'channel_not_found' })
      expect(await c.topics.loadMain('A')).toBe(false)
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    } finally {
      await c.sync.close()
    }
  })

  it('production Session with Unread issues zero Topic summary reads on quiet public switch-back and refreshes only stale Topic scopes', async () => {
    const c1Unread: UnreadChannel = {
      ...channel('c1', 'general'),
      history_generation: GEN,
      as_of_seq: 5,
      read_seq: 5,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const c2Unread: UnreadChannel = {
      ...channel('c2', 'random'),
      history_generation: GEN,
      as_of_seq: 1,
      read_seq: 1,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const listChannelsSpy = vi.spyOn(api, 'listChannels').mockResolvedValue(
      ok<ChannelList>({ history_generation: GEN, channels: [c1Unread, c2Unread] }),
    )
    const net = fakeNetwork()
    const opts = net.options('me')
    const summarySpy = vi.fn(opts.topicsApi!.getTopicSummary)
    const timelineSpy = vi.fn(opts.topicsApi!.listTimeline)
    const session = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      initialRole: 'member',
      onEnded: vi.fn(),
      ...opts,
      channelsApi: undefined,
      unreadApi: undefined,
      topicsApi: { ...opts.topicsApi!, listTimeline: timelineSpy, getTopicSummary: summarySpy },
    })
    try {
      net.timelines.c1 = ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        observed_seq: 5,
        has_more: false,
        items: [
          { kind: 'topic', topic: { ...summary('T1', 3, 2), read_seq: 3, unread_count: 0, latest_message: channelMsg('c1', 3, 'T1') } },
          { kind: 'topic', topic: { ...summary('T2', 5, 2), read_seq: 5, unread_count: 0, latest_message: channelMsg('c1', 5, 'T2') } },
        ],
      })
      net.timelines.c2 = ok(pageFor('c2', 1, 1))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 5)
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(2)

      // Switch to c2 then quietly back to c1.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()

      summarySpy.mockClear()
      timelineSpy.mockClear()
      const listCallsBefore = listChannelsSpy.mock.calls.length

      session.channels.select('c1')
      await settle()
      expect(summarySpy).not.toHaveBeenCalled()
      expect(timelineSpy).not.toHaveBeenCalled()
      expect(listChannelsSpy).toHaveBeenCalledTimes(listCallsBefore)

      net.subscribed('c1', 5)
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(2)
      expect(summarySpy).not.toHaveBeenCalled()
      expect(timelineSpy).not.toHaveBeenCalled()
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(0)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(0)
    } finally {
      session.close()
      listChannelsSpy.mockRestore()
    }
  })

  it('leaving before confirmation keeps staleSummaries for the next confirmation', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const t1m2 = channelMsg('A', 2, 'T1')
      const t1m3 = channelMsg('A', 3, 'T1')
      const t2m5 = channelMsg('A', 5, 'T2')
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            observed_seq: 5,
            has_more: false,
            items: [
              { kind: 'topic', topic: { ...summary('T1', 3, 2), latest_message: t1m3 } },
              { kind: 'topic', topic: { ...summary('T2', 5, 1), latest_message: t2m5 } },
            ],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockResolvedValue(ok({
        history_generation: GEN,
        as_of_seq: 6,
        observed_seq: 6,
        topic: { ...summary('T1', 3, 2), latest_message: { ...t1m3, body: 'refreshed' } },
      }))

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()

      // Leave A -> visit B.
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      // Return to A: replay delivers an edit to older message seq=2 (version=6) in T1, advancing cursor to 6, before subscribed.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'edit',
        seq: 6,
        message: { ...t1m2, version: 6, body: 'edited older' },
      })
      await flush()
      expect(c.sync.get().channels.A.cursor).toBe(6)
      expect(c.topics.isSummaryStale('A', 'T1')).toBe(true)

      // Leave A AGAIN before confirmation arrives!
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      // Return to A and confirm at caught_up_seq=6 (first subscribed completes the superseded watch; second confirms the new watch).
      c.topicsApi.getTopicSummary.mockClear()
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()
      expect(c.sync.get().channels.A.subscription?.confirmed).toBe(true)

      // T1's dirty mark must have survived the unconfirmed leave; only T1 refreshes.
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(1)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledWith('A', 'T1', expect.anything())
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('cross-device read while inactive refreshes only that Topic on return', async () => {
    const c1Unread: UnreadChannel = {
      ...channel('c1', 'general'),
      history_generation: GEN,
      as_of_seq: 5,
      read_seq: 2,
      unread_count: 2,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const c2Unread: UnreadChannel = {
      ...channel('c2', 'random'),
      history_generation: GEN,
      as_of_seq: 1,
      read_seq: 1,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const listChannelsSpy = vi.spyOn(api, 'listChannels').mockResolvedValue(
      ok<ChannelList>({ history_generation: GEN, channels: [c1Unread, c2Unread] }),
    )
    const net = fakeNetwork()
    const opts = net.options('me')
    const summarySpy = vi.fn(async (ch: string, topicId: string): Promise<Result<TopicSummaryResponse>> => ok({
      history_generation: GEN,
      as_of_seq: 5,
      observed_seq: 5,
      topic: { ...summary(topicId, topicId === 'T1' ? 3 : 5, 2), read_seq: 5, unread_count: 0, latest_message: channelMsg(ch, topicId === 'T1' ? 3 : 5, topicId) },
    }))
    const session = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      initialRole: 'member',
      onEnded: vi.fn(),
      ...opts,
      channelsApi: undefined,
      unreadApi: undefined,
      topicsApi: { ...opts.topicsApi!, getTopicSummary: summarySpy },
    })
    try {
      net.timelines.c1 = ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        observed_seq: 5,
        has_more: false,
        items: [
          { kind: 'topic', topic: { ...summary('T1', 3, 2), read_seq: 1, unread_count: 1, latest_message: channelMsg('c1', 3, 'T1') } },
          { kind: 'topic', topic: { ...summary('T2', 5, 2), read_seq: 2, unread_count: 1, latest_message: channelMsg('c1', 5, 'T2') } },
        ],
      })
      net.timelines.c2 = ok(pageFor('c2', 1, 1))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 5)
      await settle()
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(1)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(1)

      // Switch to c2 so c1 is retained inactive.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()
      summarySpy.mockClear()

      // Cross-device read marks T1 read while c1 is inactive; no fetch while inactive.
      net.event({ type: 'read_position_changed', channel_id: 'c1', topic_id: 'T1', read_seq: 3 })
      await settle()
      expect(summarySpy).not.toHaveBeenCalled()

      // Switch back to c1: only T1 refreshes; T2 stays untouched.
      session.channels.select('c1')
      await settle()
      net.subscribed('c1', 5)
      await settle()
      await settle()
      expect(summarySpy).toHaveBeenCalledWith('c1', 'T1', expect.anything())
      expect(summarySpy.mock.calls.every(([, topic]) => topic === 'T1')).toBe(true)
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(0)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(1)
    } finally {
      session.close()
      listChannelsSpy.mockRestore()
    }
  })

  it('summary refresh replaces a tombstoned latest excerpt with an older Message', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const olderSurviving = { ...channelMsg('A', 3, 'T1'), body: 'older surviving' }
      const deletedLatest = { ...channelMsg('A', 5, 'T1'), body: 'will be deleted' }
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            observed_seq: 5,
            has_more: false,
            items: [{ kind: 'topic', topic: { ...summary('T1', 5, 2), latest_message: deletedLatest } }],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 6,
        observed_seq: 6,
        topic: { ...summary('T1', 3, 1), latest_message: olderSurviving },
      }))

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()

      // Switch away then return with a tombstone for seq 5 at version 6.
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'delete',
        seq: 6,
        message: { ...deletedLatest, version: 6, deleted: true, body: undefined, mentions: undefined },
      })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()

      const line = c.topics.get('A').lines.find(l => l.kind === 'topic' && l.topicId === 'T1')
      expect(line?.kind).toBe('topic')
      if (line?.kind === 'topic') {
        expect(line.latestMessage.id).toBe(olderSurviving.id)
        expect(line.latestMessage.deleted).toBe(false)
        expect(line.latestMessage.body).toBe('older surviving')
      }
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('summary refresh returning 404 topic_not_found removes the retained summary line', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const onlyMsg = { ...channelMsg('A', 3, 'T1'), body: 'last message in T1' }
      const t2Msg = { ...channelMsg('A', 5, 'T2'), body: 'surviving T2' }
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            observed_seq: 5,
            has_more: false,
            items: [
              { kind: 'topic', topic: { ...summary('T1', 3, 1), latest_message: onlyMsg } },
              { kind: 'topic', topic: { ...summary('T2', 5, 1), latest_message: t2Msg } },
            ],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'topic_not_found' })

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'topic' ? l.topicId : '')).toEqual(['T1', 'T2'])

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'delete',
        seq: 6,
        message: { ...onlyMsg, version: 6, deleted: true, body: undefined, mentions: undefined },
      })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()

      expect(c.topics.get('A').lines.map(l => l.kind === 'topic' ? l.topicId : '')).toEqual(['T2'])
      expect(c.topics.get('A').topics.map(t => t.topicId)).toEqual(['T2'])
      expect(c.topics.get('A').topic('T1').notFound).toBe(true)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('confirmed DM renders cached Messages after reconnect', async () => {
    const net = fakeNetwork()
    const dm1 = dm('dm1', { history_generation: GEN, as_of_seq: 2, read_seq: 2, main_unread_count: 0, unread_count: 0 })
    const dmMsgs = [
      { ...record(1, 'dm1'), id: 'dm1-m1', body: 'first dm', sender: 'peer' },
      { ...record(2, 'dm1'), id: 'dm1-m2', body: 'second dm', sender: 'peer' },
    ]
    net.pages.dm1 = ok({ history_generation: GEN, as_of_seq: 2, observed_seq: 2, has_more: false, messages: dmMsgs })
    net.timelines.c1 = ok(pageFor('c1', 1, 2))
    const session = createSession({
      selfId: 'me',
      initialRole: 'admin',
      onEnded: vi.fn(),
      ...net.options('me'),
      dmsApi: {
        changes: async ({ lane }) => ok({ dms: [{ id: dm1.id, kind: dm1.kind, peer: dm1.peer }], next_cursor: lane, caught_up: true }),
        list: async () => ok({ history_generation: GEN, dms: [dm1], next_cursor: null }),
        open: async () => ok(dm1),
      },
    })
    try {
      net.lists[0].resolve(ok({ history_generation: GEN, channels: [channel('c1', 'general')] }))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 2)
      await settle()
      net.event({ type: 'activity_ready' })
      await vi.advanceTimersByTimeAsync(1_000)
      await settle()

      // Open DM dm1 and confirm subscription so sync holds its Messages.
      session.channels.selectHint('dm1')
      await settle()
      net.subscribed('dm1', 2)
      await settle()
      expect(session.topics.get('dm1').lines).toHaveLength(2)

      // Switch to c1 so dm1 is inactive, then drop the connection.
      session.channels.select('c1')
      await settle()
      net.subscribed('c1', 2)
      await settle()
      net.socket.onClose(1006)
      await settle()

      // Switch back to dm1 while disconnected: withheld before reconnect confirmation.
      session.channels.selectHint('dm1')
      await settle()
      expect(session.topics.get('dm1').lines).toEqual([])

      // Reconnect and confirm dm1: the confirmed, authorized DM renders its Messages from sync.
      await vi.advanceTimersByTimeAsync(10_000)
      net.socket.onReady()
      await settle()
      expect(session.topics.get('dm1').awaitingConfirmation).toBe(true)
      expect(session.topics.get('dm1').lines).toEqual([])

      net.subscribed('dm1', 2)
      await settle()
      expect(session.topics.get('dm1').awaitingConfirmation).toBe(false)
      expect(session.topics.get('dm1').lines.length).toBeGreaterThan(0)
      expect(session.topics.get('dm1').lines.map(l => l.kind === 'message' ? l.message.id : '')).toEqual(
        session.sync.get().channels.dm1?.messages.map(m => m.id),
      )
    } finally {
      session.close()
    }
  })

  it('quiet switch-back after an unrelated Message rereads only the changed Topic', async () => {
    const c1Unread: UnreadChannel = {
      ...channel('c1', 'general'),
      history_generation: GEN,
      as_of_seq: 5,
      read_seq: 5,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const c2Unread: UnreadChannel = {
      ...channel('c2', 'random'),
      history_generation: GEN,
      as_of_seq: 1,
      read_seq: 1,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    let listChannelsResult: ChannelList = { history_generation: GEN, channels: [c1Unread, c2Unread] }
    const listChannelsSpy = vi.spyOn(api, 'listChannels').mockImplementation(async () => ok(listChannelsResult))
    const net = fakeNetwork()
    const opts = net.options('me')
    const summarySpy = vi.fn(async (ch: string, topicId: string): Promise<Result<TopicSummaryResponse>> => ok({
      history_generation: GEN,
      as_of_seq: 7,
      observed_seq: 7,
      topic: { ...summary(topicId, topicId === 'T1' ? 3 : 7, 3), read_seq: 5, unread_count: topicId === 'T2' ? 1 : 0, latest_message: channelMsg(ch, topicId === 'T1' ? 3 : 7, topicId) },
    }))
    const timelineSpy = vi.fn(opts.topicsApi!.listTimeline)
    const session = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      initialRole: 'member',
      onEnded: vi.fn(),
      ...opts,
      channelsApi: undefined,
      unreadApi: undefined,
      topicsApi: { ...opts.topicsApi!, listTimeline: timelineSpy, getTopicSummary: summarySpy },
    })
    try {
      net.timelines.c1 = ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        observed_seq: 5,
        has_more: false,
        items: [
          { kind: 'topic', topic: { ...summary('T1', 3, 2), read_seq: 3, unread_count: 0, latest_message: channelMsg('c1', 3, 'T1') } },
          { kind: 'topic', topic: { ...summary('T2', 5, 2), read_seq: 5, unread_count: 0, latest_message: channelMsg('c1', 5, 'T2') } },
        ],
      })
      net.timelines.c2 = ok(pageFor('c2', 1, 1))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 5)
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(2)

      // An unrelated main-timeline Message advances c1's cursor from 5 to 6 before leaving.
      net.event({ type: 'message', kind: 'create', seq: 6, message: { ...channelMsg('c1', 6, null), sender: 'other', body: 'main-only' } })
      await settle()
      expect(session.sync.get().channels.c1?.cursor).toBe(6)
      listChannelsResult = { history_generation: GEN, channels: [{ ...c1Unread, as_of_seq: 6, unread_count: 1, main_unread_count: 1 }, c2Unread] }

      // Leave c1 for c2, then quietly switch back to c1.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()

      summarySpy.mockClear()
      timelineSpy.mockClear()

      session.channels.select('c1')
      await settle()
      net.subscribed('c1', 6)
      await settle()
      await settle()

      // Zero Topic summary reads for unchanged T1 and T2 even though cursor (6) > baseline as_of_seq (5).
      expect(summarySpy).not.toHaveBeenCalled()
      expect(timelineSpy).not.toHaveBeenCalled()
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(0)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(0)

      // Now leave c1 again and replay a new Message in T2 (seq 7) on return; only T2 refreshes, T1 stays at zero reads.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()
      summarySpy.mockClear()

      session.channels.select('c1')
      await settle()
      net.event({ type: 'message', kind: 'create', seq: 7, message: { ...channelMsg('c1', 7, 'T2'), sender: 'other', body: 'new in T2' } })
      net.subscribed('c1', 7)
      await settle()
      await settle()

      expect(summarySpy).toHaveBeenCalledWith('c1', 'T2', expect.anything())
      expect(summarySpy.mock.calls.every(([, topic]) => topic === 'T2')).toBe(true)
    } finally {
      session.close()
      listChannelsSpy.mockRestore()
    }
  })

  it('stale topic_not_found older than a newer Create keeps the Topic', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const onlyMsg = { ...channelMsg('A', 3, 'T1'), body: 'last message in T1' }
      const t2Msg = { ...channelMsg('A', 5, 'T2'), body: 'surviving T2' }
      const delayed404 = deferred<Result<TopicSummaryResponse>>()
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            observed_seq: 5,
            has_more: false,
            items: [
              { kind: 'topic', topic: { ...summary('T1', 3, 1), latest_message: onlyMsg } },
              { kind: 'topic', topic: { ...summary('T2', 5, 1), latest_message: t2Msg } },
            ],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockReturnValueOnce(delayed404.promise)

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      // Return to A with delete of T1's last Message; summary read for T1 starts and is held.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'delete',
        seq: 6,
        message: { ...onlyMsg, version: 6, deleted: true, body: undefined, mentions: undefined },
      })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledWith('A', 'T1', expect.anything())

      // While the 404 summary response is held, a newer Create arrives in T1 at seq 7.
      const revived = { ...channelMsg('A', 7, 'T1'), body: 'revived in T1' }
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 7, message: revived })
      await flush()

      // Release the delayed 404 topic_not_found: T1 must stay with the newer Create.
      delayed404.resolve({ ok: false, kind: 'http', status: 404, error: 'topic_not_found' })
      await flush()
      await flush()

      const t1Line = c.topics.get('A').lines.find(l => l.kind === 'topic' && l.topicId === 'T1')
      expect(t1Line?.kind).toBe('topic')
      if (t1Line?.kind === 'topic') {
        expect(t1Line.latestMessage.id).toBe(revived.id)
        expect(t1Line.latestMessage.body).toBe('revived in T1')
      }
      expect(c.topics.get('A').topics.map(t => t.topicId)).toEqual(['T2', 'T1'])
      expect(c.topics.get('A').topic('T1').notFound).toBe(false)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })
})
