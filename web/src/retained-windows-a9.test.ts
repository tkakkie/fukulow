import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActivity } from './activity'
import type { Channel, ChannelEventPage, Message, MessagePage, Result, TimelinePage } from './api'
import { startInitialTimeline } from './initial-timeline'
import { flush } from './sync-test-helpers'
import { deferred, ok, summary, topicClient } from './topic-test-helpers'
import { createTopicSync } from './topic-sync'
import { createTopics } from './topics'
import { fakeNetwork } from './adapter-test-helpers.svelte'
import { GEN, GEN_2, channelMsg, pageFor } from './retained-windows-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('retained inactive projection windows — A9 revoke fencing (#1183)', () => {
  it('regression: channel_access_revoked on a watched open Topic keeps displayed messages visible during C9 and purges on unwatch', async () => {
    const c = topicClient()
    try {
      const topicMsg = channelMsg('A', 2, 'T')
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T', 2, 1), latest_message: topicMsg } }],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        messages: [topicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await c.topics.loadTopic('A', 'T')
      await flush()
      expect(c.topics.get('A').topic('T').messages.map(m => m.id)).toEqual([topicMsg.id])

      // Removing a member delivers both channel_access_revoked and channel_access_lost while the Topic is open.
      c.sync.channelAccess.revoke('A')
      c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' })
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').topic('T').messages.map(m => m.id)).toEqual([topicMsg.id])

      // Navigating away purges the revoked window so it is not retained.
      await c.sync.unwatch('A')
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').topic('T').messages).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('denial: between A9 revoke and C9, new Channel reads return no pre-revoke data while only the open Topic stays frozen', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const mainMsg: Message = { ...channelMsg('A', 1), body: 'pre-revoke main body' }
      const openTopicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'pre-revoke open topic body' }
      const otherTopicMsg: Message = { ...channelMsg('A', 3, 'T2'), body: 'pre-revoke other topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 3,
        observed_seq: 3,
        has_more: false,
        items: [
          { kind: 'message', message: mainMsg },
          { kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: openTopicMsg } },
          { kind: 'topic', topic: { ...summary('T2', 3, 1), latest_message: otherTopicMsg } },
        ],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 3,
        observed_seq: 3,
        has_more: false,
        messages: [openTopicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()
      await c.topics.loadTopic('A', 'T1')
      await flush()
      expect(c.topics.get('A').lines).toHaveLength(3)
      expect(c.topics.get('A').topics).toHaveLength(2)
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // A9 revoke arrives before C9 (channel_access_lost is NOT delivered yet).
      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      // Only the already-displayed open Topic stays frozen; main window, Topic lines, summaries, other Topics, and countMessages expose no pre-revoke data.
      expect(c.topics.get('A').unavailable).toBe(false)
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').topic('T2').messages).toEqual([])
      expect([...c.topics.countMessages('A')].flatMap(iter => [...iter])).toEqual([])

      // Cached Topic summary reads must return no pre-revoke baseline or latest_message.
      const cachedT1 = await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)
      const cachedT2 = await c.topics.readTopicSummary('A', 'T2', { asOfSeq: 0, readSeq: 0, after: 0 }, true)
      expect(cachedT1).toBeUndefined()
      expect(cachedT2).toBeUndefined()

      // Other new reads of the Channel are fenced until C9 or re-grant.
      const summaryRes = await c.topics.activitySummary('A', 'T1')
      expect(summaryRes.ok).toBe(false)
      await c.topics.loadSummary('A', 'T1')
      await c.topics.ensureSummary('A', 'T2')
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T2')
      await c.topics.loadTopicLatest('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').topic('T2').messages).toEqual([])
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // Incoming sync events between A9 and C9 do not repopulate the revoked window.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 4, message: channelMsg('A', 4) })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // Re-grant drops the frozen pre-revoke window and allows fresh authorized reads.
      const freshMsg: Message = { ...channelMsg('A', 10), body: 'post-regrant body' }
      const freshPage = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(freshPage.promise)
      c.sync.channelAccess.grant('A')
      expect(c.topics.get('A').topic('T1').messages).toEqual([])
      expect(c.topics.get('A').lines).toEqual([])
      freshPage.resolve(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: A9 revoke on watched main timeline with no open Topic fences reads, cached summaries, and live or replay records until C9 or re-grant', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const mainMsg: Message = { ...channelMsg('A', 1), body: 'pre-revoke main body' }
      const topicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'pre-revoke topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [
          { kind: 'message', message: mainMsg },
          { kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: topicMsg } },
        ],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      expect(c.topics.get('A').lines).toHaveLength(2)

      // Start an in-flight gap fill before A9 revoke so its late response is also tested between A9 and C9.
      const pendingGapFill = deferred<Result<ChannelEventPage>>()
      c.listChannelEvents.mockReturnValueOnce(pendingGapFill.promise)
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 4, message: channelMsg('A', 4) })
      await vi.advanceTimersByTimeAsync(150)
      await flush()
      expect(c.listChannelEvents).toHaveBeenCalledTimes(1)

      // A9 revoke on watched main timeline with no open Topic.
      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect([...c.topics.countMessages('A')].flatMap(iter => [...iter])).toEqual([])

      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect((await c.topics.activitySummary('A', 'T1')).ok).toBe(false)
      await c.topics.loadSummary('A', 'T1')
      await c.topics.ensureSummary('A', 'T1')
      await c.topics.retrySummary('A', 'T1')
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadTopicLatest('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      // Live Creates, subscription replay, and in-flight gap-fill responses between A9 and C9 must not update topics state.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 5, message: channelMsg('A', 5) })
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 6, message: channelMsg('A', 6, 'T1') })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      pendingGapFill.resolve(ok({
        history_generation: GEN,
        events: [
          { type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3) },
          { type: 'message', kind: 'create', seq: 4, message: channelMsg('A', 4, 'T1') },
        ],
        has_more: false,
      }))
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').topic('T1').messages).toEqual([])

      // Re-grant reopens fresh authorized reads.
      const freshMsg: Message = { ...channelMsg('A', 10), body: 'post-regrant' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      c.sync.channelAccess.grant('A')
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: A9 revoke while Topic load is pending fences its late response, subsequent reads, and incoming records', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const topicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'pending topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: topicMsg } }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      // Start Topic load so T1 is pending (not yet initialized) when A9 arrives.
      const pendingTopic = deferred<Result<MessagePage>>()
      c.topicsApi.listTopicMessages.mockReturnValueOnce(pendingTopic.promise)
      const topicLoad = c.topics.loadTopic('A', 'T1')
      await flush()
      expect(c.topics.get('A').topic('T1').initialized).toBe(false)

      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      // Late pre-revoke Topic response arrives and must not publish.
      pendingTopic.resolve(ok({
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        messages: [topicMsg],
      }))
      await topicLoad
      await flush()
      expect(c.topics.get('A').topic('T1').messages).toEqual([])
      expect(c.topics.get('A').topic('T1').initialized).toBe(false)

      // Subsequent reads must stay fenced until C9 or re-grant.
      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect(await c.topics.loadMain('A')).toBe(false)
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadSummary('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      // Incoming records must not be applied to topics state.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3, 'T1') })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topic('T1').messages).toEqual([])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: A9 revoke when Channel has no window fences subsequent reads and incoming records until C9 or re-grant', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 2)))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      // Drop A's window while unwatched, then re-watch A without creating a topics window.
      await c.sync.unwatch('A')
      c.topics.activityAccess('A')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      // A9 revoke arrives while A has no window in topics.
      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect((await c.topics.activitySummary('A', 'T1')).ok).toBe(false)
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadSummary('A', 'T1')
      await c.topics.ensureSummary('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3) })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])

      // Re-grant clears the per-Channel revoke even when no window existed.
      const freshMsg: Message = { ...channelMsg('A', 10), body: 'regranted' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        observed_seq: 10,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      c.sync.channelAccess.grant('A')
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: epoch change between A9 revoke and C9 keeps Channel reads and incoming records fenced until C9 or re-grant', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const openTopicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'frozen topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: openTopicMsg } }],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        messages: [openTopicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await c.topics.loadTopic('A', 'T1')
      await flush()
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // A9 revoke arrives before C9.
      c.sync.channelAccess.revoke('A')
      const epochBefore = c.sync.get().historyEpoch

      // Trigger an Organization history epoch change between A9 and C9; the frozen open Topic stays displayed until C9.
      c.sync.observeHistoryGeneration(GEN_2)
      await flush()
      expect(c.sync.get().historyEpoch).toBeGreaterThan(epochBefore)

      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      // Reads and incoming records stay fenced until C9 or re-grant while the already-displayed open Topic stays frozen.
      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect((await c.topics.activitySummary('A', 'T1')).ok).toBe(false)
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadSummary('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      c.handlers.at(-1)!.onEvent({ type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3, null, GEN_2) })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // C9 arrives, keeping the frozen open Topic visible, then re-grant reopens reads.
      await c.sync.channelUnavailable('A')
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      const freshMsg: Message = { ...channelMsg('A', 20, null, GEN_2), body: 'post-c9-regrant' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN_2,
        as_of_seq: 20,
        observed_seq: 20,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      c.sync.channelAccess.grant('A')
      await c.sync.watch('A')
      c.handlers.at(-1)!.onReady()
      c.handlers.at(-1)!.onEvent({ history_generation: GEN_2, type: 'subscribed', channel_id: 'A', caught_up_seq: 20 })
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: cold-start A9 revoke during early Timeline fences Topic reads and late pre-revoke ACK', async () => {
    const earlyRead = deferred<Result<TimelinePage>>()
    const early = startInitialTimeline({
      organizationId: 'o',
      channelHint: 'A',
      accountSignal: new AbortController().signal,
      load: () => earlyRead.promise,
      onEnded: vi.fn(),
      onUnavailable: vi.fn(),
    })
    const net = fakeNetwork()
    const sendAck = deferred<Result<Message>>()
    const rawSyncApi = net.options('me').sync!.api!
    const topicsApi = {
      ...net.options('me').topicsApi!,
      listTimeline: vi.fn(net.options('me').topicsApi!.listTimeline),
      listTopics: vi.fn(net.options('me').topicsApi!.listTopics),
      listTopicMessages: vi.fn(net.options('me').topicsApi!.listTopicMessages),
      getTopicSummary: vi.fn(net.options('me').topicsApi!.getTopicSummary),
    }
    const { sync, topics } = createTopicSync({
      selfId: 'me',
      ...net.options('me').sync,
      api: { ...rawSyncApi, sendMessage: vi.fn(() => sendAck.promise) },
      topicsApi,
      initialTimeline: early,
    })
    try {
      await sync.start()
      net.socket.onReady()
      const watchPromise = sync.watch('A')
      await flush()
      const sending = sync.getTimeline('A').send('pre-revoke send')
      await flush()

      // A9 revoke arrives while early Timeline and pre-revoke send are both pending.
      sync.channelAccess.revoke('A')
      early.discard('A')
      await flush()

      // Unrelated Topic reads stay fenced.
      await topics.loadList('A')
      await topics.loadTopic('A', 'T1')
      await topics.loadSummary('A', 'T1')
      await flush()
      expect(topicsApi.listTimeline).not.toHaveBeenCalled()
      expect(topicsApi.listTopics).not.toHaveBeenCalled()
      expect(topicsApi.listTopicMessages).not.toHaveBeenCalled()
      expect(topicsApi.getTopicSummary).not.toHaveBeenCalled()

      // Late pre-revoke ACK and early Timeline response must not appear in the main projection.
      sendAck.resolve(ok({ ...channelMsg('A', 9), sender: 'me', body: 'pre-revoke send' }))
      earlyRead.resolve(ok(pageFor('A', 1, 2)))
      await Promise.all([watchPromise, sending])
      await flush()
      expect(topics.get('A').lines).toEqual([])
      expect(topics.get('A').main.asOfSeq).toBeUndefined()
    } finally {
      await sync.close()
    }
  })

  it('denial: versionEpoch change between A9 revoke and C9 preserves the already-displayed frozen open Topic until C9', async () => {
    const c = topicClient()
    let extraVersionEpoch = 0
    const listeners = new Set<Parameters<typeof c.sync.subscribe>[0]>()
    const syncProxy = {
      ...c.sync,
      get() {
        const state = c.sync.get()
        if (extraVersionEpoch === 0 || !state.channels['A']) return state
        return {
          ...state,
          channels: {
            ...state.channels,
            A: { ...state.channels['A'], versionEpoch: state.channels['A'].versionEpoch + extraVersionEpoch },
          },
        }
      },
      subscribe(listener: Parameters<typeof c.sync.subscribe>[0]) {
        listeners.add(listener)
        const off = c.sync.subscribe(listener)
        return () => { listeners.delete(listener); off() }
      },
    }
    const topics = createTopics(syncProxy, { api: c.topicsApi, channelAccess: c.sync.channelAccess })
    try {
      const openTopicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'frozen across versionEpoch' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: openTopicMsg } }],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        messages: [openTopicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await topics.loadTopic('A', 'T1')
      await flush()
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // A9 revoke freezes the already-displayed open Topic.
      c.sync.channelAccess.revoke('A')
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // versionEpoch advances between A9 and C9: the frozen open Topic must stay displayed until C9.
      extraVersionEpoch = 1
      for (const listener of listeners) listener(new Set(['A']))
      await flush()
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])
      expect(topics.get('A').lines).toEqual([])

      // C9 arrives and still keeps the frozen open Topic visible until unwatch.
      c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' })
      await flush()
      expect(topics.get('A').unavailable).toBe(true)
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])
    } finally {
      topics.close()
      await c.sync.close()
    }
  })

  it('denial: queued loadTopic before A9 revoke does not call listTopicMessages after A9', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: channelMsg('A', 2, 'T1') } }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      const callsBefore = c.topicsApi.listTopicMessages.mock.calls.length
      const pending = c.topics.loadTopic('A', 'T1')
      c.sync.channelAccess.revoke('A')
      await pending
      await flush()
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(callsBefore)
    } finally {
      await c.sync.close()
    }
  })
})
