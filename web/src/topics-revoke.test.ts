import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { MessagePage, Result, TopicPage, TopicSummaryResponse } from './api'
import { flush } from './sync-test-helpers'
import { deferred, msg, ok, summary, topicClient } from './topic-test-helpers'

const generation = '00000000-0000-4000-8000-000000000515'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('A9 revoke keeps only the already-displayed open Topic frozen while hiding main lines, Topic list and other Topics and blocking new reads', async () => {
  const c = topicClient()
  try {
    const t1Msg = { ...msg(1, 'T1'), body: 'open topic body' }
    const t2Msg = { ...msg(2, 'T2'), body: 'other topic body' }
    const mainMsg = { ...msg(3), body: 'main body' }
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      authors: { identities: [] },
      history_generation: generation, as_of_seq: 10, observed_seq: 10,
      items: [
        { kind: 'topic', topic: { ...summary('T1', 1, 1), latest_message: t1Msg } },
        { kind: 'topic', topic: { ...summary('T2', 2, 1), latest_message: t2Msg } },
        { kind: 'message', message: mainMsg },
      ],
      has_more: true,
    }))
    await c.boot()
    c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
      history_generation: generation, as_of_seq: 10, observed_seq: 10, messages: [t1Msg], has_more: true,
    }))
    await c.topics.loadTopic('A', 'T1')
    expect(c.topics.get('A').lines).toHaveLength(3)
    expect(c.topics.get('A').topics).toHaveLength(2)
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id1'])

    const pendingList = deferred<Result<TopicPage>>()
    c.topicsApi.listTopics.mockReturnValueOnce(pendingList.promise)
    const loadingList = c.topics.loadList('A')
    await flush()

    const listCalls = c.topicsApi.listTopics.mock.calls.length
    const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
    const topicCalls = c.topicsApi.listTopicMessages.mock.calls.length
    const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

    c.sync.channelAccess.revoke('A')

    // Only the already-displayed open Topic stays visible, frozen as displayed.
    const revokedView = c.topics.get('A')
    expect(revokedView.lines).toEqual([])
    expect(revokedView.topics).toEqual([])
    expect(revokedView.topic('T1')).toMatchObject({
      messages: [t1Msg],
      loading: false,
      hasMore: false,
      hasNewer: false,
      error: false,
    })
    expect(revokedView.topic('T2').messages).toEqual([])
    expect(c.topics.countMessages('A')).toEqual([])

    // Late response, live arrival, and new reads cannot update anything for A.
    pendingList.resolve(ok({ history_generation: generation, as_of_seq: 4, observed_seq: 4, topics: [{ ...summary('T2', 2, 2), latest_message: t2Msg }], has_more: false }))
    await loadingList
    c.event(4, 'T1')
    await c.topics.loadMain('A')
    await c.topics.loadList('A')
    await c.topics.loadTopic('A', 'T1')
    await c.topics.loadTopic('A', 'T2')
    await c.topics.loadSummary('A', 'T1')
    expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
    expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicCalls)
    expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id1'])
    expect(c.topics.get('A').lines).toEqual([])
    expect(c.topics.get('A').topics).toEqual([])

    // C9 arrives and still keeps the open Topic frozen as displayed.
    c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' })
    await flush()
    expect(c.topics.get('A').unavailable).toBe(true)
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id1'])
  } finally {
    await c.sync.close()
  }
})

it('re-grant after A9 revoke discards late pre-revoke Topic projection responses and loads fresh data', async () => {
  const c = topicClient()
  try {
    const t1Pre = { ...msg(1, 'T1'), body: 'pre-revoke' }
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      authors: { identities: [] },
      history_generation: generation, as_of_seq: 1, observed_seq: 1,
      items: [{ kind: 'topic', topic: { ...summary('T1', 1, 1), latest_message: t1Pre } }],
      has_more: false,
    }))
    await c.boot()

    const preTopic = deferred<Result<MessagePage>>()
    const preSummary = deferred<Result<TopicSummaryResponse>>()
    c.topicsApi.listTopicMessages.mockReturnValueOnce(preTopic.promise)
    c.topicsApi.getTopicSummary.mockReturnValueOnce(preSummary.promise)
    const oldTopicRead = c.topics.loadTopic('A', 'T1')
    const oldSummaryRead = c.topics.loadSummary('A', 'T1')
    await flush()

    c.sync.channelAccess.revoke('A')

    const t1Fresh = { ...msg(10, 'T1'), body: 'post-regrant' }
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      authors: { identities: [] },
      history_generation: generation, as_of_seq: 10, observed_seq: 10,
      items: [{ kind: 'topic', topic: { ...summary('T1', 10, 1), latest_message: t1Fresh } }],
      has_more: false,
    }))
    c.sync.channelAccess.grant('A')
    await flush()

    c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
      history_generation: generation, as_of_seq: 10, observed_seq: 10, messages: [t1Fresh], has_more: false,
    }))
    await c.topics.loadTopic('A', 'T1')
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id10'])

    preTopic.resolve(ok({ history_generation: generation, as_of_seq: 1, observed_seq: 1, messages: [t1Pre], has_more: false }))
    preSummary.resolve(ok({ history_generation: generation, as_of_seq: 1, observed_seq: 1, topic: { ...summary('T1', 1, 99), latest_message: t1Pre } }))
    await Promise.all([oldTopicRead, oldSummaryRead])
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id10'])
    expect(c.topics.get('A').topics.find(t => t.topicId === 'T1')?.baseline?.summary.message_count).toBe(1)
  } finally {
    await c.sync.close()
  }
})

it('A9 revoke before the next microtask cancels a queued loadTopic transport call', async () => {
  const c = topicClient()
  try {
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      authors: { identities: [] },
      history_generation: generation, as_of_seq: 1, observed_seq: 1,
      items: [{ kind: 'topic', topic: { ...summary('T1', 1, 1), latest_message: msg(1, 'T1') } }],
      has_more: false,
    }))
    await c.boot()
    const callsBefore = c.topicsApi.listTopicMessages.mock.calls.length

    const loading = c.topics.loadTopic('A', 'T1')
    // Deliver A9 synchronously before the deferred microtask dispatches the GET.
    c.sync.channelAccess.revoke('A')
    await loading
    await flush()

    expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(callsBefore)
  } finally {
    await c.sync.close()
  }
})

it('an Organization history reset after A9 revoke preserves the frozen open Topic until C9', async () => {
  const c = topicClient()
  try {
    const t1Msg = { ...msg(1, 'T1'), body: 'frozen across history reset' }
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      authors: { identities: [] },
      history_generation: generation, as_of_seq: 2, observed_seq: 2,
      items: [{ kind: 'topic', topic: { ...summary('T1', 1, 1), latest_message: t1Msg } }],
      has_more: false,
    }))
    await c.boot()
    c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
      history_generation: generation, as_of_seq: 2, observed_seq: 2, messages: [t1Msg], has_more: false,
    }))
    await c.topics.loadTopic('A', 'T1')
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id1'])

    c.sync.channelAccess.revoke('A')
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id1'])

    // Trigger an Organization history reset while A is revoked (before C9).
    c.sync.observeHistoryGeneration('00000000-0000-4000-8000-000000000999')
    await flush()

    expect(c.sync.get().historyEpoch).toBe(1)
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id1'])
    expect(c.topics.get('A').lines).toEqual([])

    // C9 transitions to unavailable while keeping the frozen Topic rows displayed.
    await c.sync.channelUnavailable('A')
    await flush()
    expect(c.topics.get('A').unavailable).toBe(true)
    expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual(['id1'])
  } finally {
    await c.sync.close()
  }
})
