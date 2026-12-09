import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as api from './api'
import { createSession } from './session'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { deferred, summary } from './topic-test-helpers'
import type { ChannelList, ReplyChainPage, ReplyCountPage, Result, TopicSummaryResponse } from './api'

const generation = '00000000-0000-4000-8000-000000000515'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const unreadRow = (id: string, seq: number, unread: number) => ({
  ...channel(id),
  history_generation: generation,
  as_of_seq: seq,
  read_seq: 0,
  unread_count: unread,
  main_unread_count: unread,
  mention_unread_count: 0,
  main_mention_unread_count: 0,
})

it('Session A9 revoke fences sync, Topics, Replies, Reply counts, search anchor, route reads, Unread and new Member panels until C9 while keeping the open Topic frozen', async () => {
  const net = fakeNetwork()
  const topicMsg = { ...record(1, 'A'), topic_id: 'T1', sender: 'other', body: 'open Topic history' }
  const mainMsg = { ...record(2, 'A'), sender: 'other', body: 'main history' }
  net.timelines.A = ok({
    authors: { identities: [] },
    history_generation: generation, as_of_seq: 2, observed_seq: 2,
    items: [
      { kind: 'topic', topic: { ...summary('T1', 1, 1), latest_message: topicMsg, unread_count: 1 } },
      { kind: 'message', message: mainMsg },
    ],
    has_more: false,
  })
  const listChannels = vi.fn(async (): Promise<Result<ChannelList>> => ok({
    history_generation: generation,
    channels: [unreadRow('A', 2, 2), unreadRow('B', 1, 0)],
  }))
  const listTopicMessages = vi.fn(async () => ok({
    history_generation: generation, as_of_seq: 2, observed_seq: 2, messages: [topicMsg], has_more: true,
  }))
  const pendingTopicMeta = deferred<Result<TopicSummaryResponse>>()
  const pendingReplyMeta = deferred<Result<ReplyChainPage>>()
  const getTopicSummary = vi.fn(() => pendingTopicMeta.promise)
  const listReplyChain = vi.fn(async (_channel: string, _anchor: string, query?: { limit?: number }) => {
    if (query?.limit === 1) return pendingReplyMeta.promise
    return ok({ history_generation: generation, as_of_seq: 2, observed_seq: 2, root_id: topicMsg.id, messages: [topicMsg], has_more: true, chain_version: 1 })
  })
  const pendingCounts = deferred<Result<ReplyCountPage>>()
  const replyCountsApi = vi.fn(() => pendingCounts.promise)
  const baseOptions = net.options('me')

  const session = createSession({
    selfId: 'me',
    organizationId: 'org',
    onEnded: vi.fn(),
    ...baseOptions,
    channelsApi: {
      listChannels,
      createChannel: vi.fn(),
    },
    unreadApi: {
      listChannels,
      markRead: async () => ok({ history_generation: generation, read_seq: 2 }),
      getTopicSummary,
    },
    topicsApi: {
      listTimeline: baseOptions.topicsApi!.listTimeline,
      listTopics: baseOptions.topicsApi!.listTopics,
      getTopicSummary,
      listTopicMessages,
    },
    repliesApi: { listReplyChain },
    replyCountsApi,
  })
  try {
    net.socket.onReady()
    await settle()
    net.event({ type: 'subscribed', channel_id: 'A', caught_up_seq: 2, history_generation: generation })
    await settle()

    await session.topics.loadTopic('A', 'T1')
    await session.replies.open('A', topicMsg)
    void session.navigationTargets.load({ organizationId: 'org', channelId: 'A', topicId: 'T1', panel: `reply:${topicMsg.id}` })
    await settle()

    expect(session.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([topicMsg.id])
    expect(session.replies.get('A').messages.map(m => m.id)).toEqual([topicMsg.id])

    // A9 revoke arrives before C9.
    net.event({ type: 'channel_access_revoked', channel_id: 'A' })
    await settle()

    // Open Topic stays visible and frozen; everything else is hidden/fenced.
    expect(session.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([topicMsg.id])
    expect(session.topics.get('A').lines).toEqual([])
    expect(session.topics.get('A').topics).toEqual([])
    expect(session.sync.getTimeline('A').get().messages).toEqual([])
    expect(session.replies.get('A').messages).toEqual([])
    expect(session.replyCounts.get('A')).toEqual({})
    expect(session.unread.get('A')).toMatchObject({ unreadCount: null, stopped: true })

    // Late pending route lookups and Reply counts cannot publish.
    pendingTopicMeta.resolve(ok({ history_generation: generation, as_of_seq: 2, observed_seq: 2, topic: { ...summary('T1', 1, 1), latest_message: topicMsg } }))
    pendingReplyMeta.resolve(ok({ history_generation: generation, as_of_seq: 2, observed_seq: 2, root_id: topicMsg.id, messages: [topicMsg], has_more: false, chain_version: 1 }))
    pendingCounts.resolve(ok({ history_generation: generation, as_of_seq: 2, counts: [{ message_id: topicMsg.id, root_id: topicMsg.id, reply_count: 5 }] }))
    await settle()
    expect(session.navigationTargets.get().topic.status).toBe('idle')
    expect(session.navigationTargets.get().reply.status).toBe('idle')
    expect(session.replyCounts.get('A')).toEqual({})

    // Opening a Member panel for the revoked Channel before C9 immediately marks it unavailable.
    const members = session.channelMembers('A')
    expect(members.get().unavailable).toBe(true)
    members.close()

    // C9 arrives on the still-open subscription while keeping the open Topic frozen.
    net.event({ type: 'channel_access_lost', channel_id: 'A' })
    await settle()
    expect(session.sync.get().channels.A.state).toBe('unavailable')
    expect(session.topics.get('A').unavailable).toBe(true)
    expect(session.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([topicMsg.id])
  } finally {
    session.close()
  }
})

it('Session A9 revoke keeps a search-opened Topic frozen, recovers an already-open Member panel on gain, and recovers unwatched Unread on fresh list without gain notice', async () => {
  const net = fakeNetwork()
  const topicMsg = { ...record(1, 'A'), topic_id: 'T1', sender: 'other', body: 'search topic row' }
  net.timelines.A = ok({
    authors: { identities: [] },
    history_generation: generation, as_of_seq: 1, observed_seq: 1,
    items: [{ kind: 'topic', topic: { ...summary('T1', 1, 1), latest_message: topicMsg, unread_count: 1 } }],
    has_more: false,
  })
  let listRows = [unreadRow('A', 1, 1), unreadRow('B', 2, 3)]
  const listChannels = vi.fn(async (): Promise<Result<ChannelList>> => ok({
    history_generation: generation,
    channels: listRows,
  }))
  const listTopicMessages = vi.fn(async (_channel: string, _topic: string, query?: { before_seq?: number }) => ok({
    history_generation: generation,
    as_of_seq: 1,
    observed_seq: 1,
    messages: query?.before_seq !== undefined ? [] : [topicMsg],
    has_more: false,
  }))
  const listMembers = vi.spyOn(api, 'listChannelMembers').mockResolvedValue(ok({
    members: [{ id: 'm1', name: 'Alice', role: 'member', manager: false }],
  }))
  const baseOptions = net.options('me')
  const session = createSession({
    selfId: 'me',
    organizationId: 'org',
    initialRole: 'owner',
    onEnded: vi.fn(),
    ...baseOptions,
    channelsApi: { listChannels, createChannel: vi.fn() },
    unreadApi: {
      listChannels,
      markRead: async () => ok({ history_generation: generation, read_seq: 1 }),
      getTopicSummary: baseOptions.unreadApi!.getTopicSummary,
    },
    topicsApi: {
      listTimeline: baseOptions.topicsApi!.listTimeline,
      listTopics: baseOptions.topicsApi!.listTopics,
      getTopicSummary: baseOptions.topicsApi!.getTopicSummary,
      listTopicMessages,
    },
  })
  try {
    net.socket.onReady()
    await settle()
    net.event({ type: 'subscribed', channel_id: 'A', caught_up_seq: 1, history_generation: generation })
    await settle()

    // Open a Topic via Search anchor AND open the Member panel BEFORE A9.
    session.searchAnchor.open({ channelId: 'A', topicId: 'T1', messageId: topicMsg.id, createdSeq: 1 })
    const members = session.channelMembers('A')
    await settle()
    expect(session.searchAnchor.get()).toMatchObject({ status: 'ready', messages: [topicMsg] })
    expect(members.get()).toMatchObject({ unavailable: false, loading: false })
    expect(members.get().members.map(m => m.id)).toEqual(['m1'])
    expect(session.unread.get('B').unreadCount).toBe(3)

    // 1) A9 revoke on A: search-opened Topic stays frozen; already-open Member panel suspends.
    net.event({ type: 'channel_access_revoked', channel_id: 'A' })
    await settle()
    expect(session.searchAnchor.get()).toMatchObject({ status: 'ready', messages: [topicMsg], hasOlder: false, hasNewer: false })
    expect(members.get().unavailable).toBe(true)

    // Gain on A before any C9 or intervening sync update: already-open Member panel must recover.
    listMembers.mockResolvedValue(ok({
      members: [{ id: 'm2', name: 'Bob', role: 'member', manager: false }],
    }))
    net.event({ type: 'channel_access_gained', channel_id: 'A' })
    await vi.advanceTimersByTimeAsync(250)
    await settle()
    expect(members.get().unavailable).toBe(false)
    expect(members.get().members.map(m => m.id)).toEqual(['m2'])
    members.close()

    // 2) A9 revoke on unwatched Channel B; gain notice is missed; fresh authoritative list restores B and its Unread badge.
    listRows = [unreadRow('A', 1, 1)]
    net.event({ type: 'channel_access_revoked', channel_id: 'B' })
    await settle()
    expect(session.channels.get().channels.some(c => c.id === 'B')).toBe(false)
    expect(session.unread.get('B').unreadCount).toBeNull()

    listRows = [unreadRow('A', 1, 1), unreadRow('B', 5, 4)]
    await session.channels.load()
    await settle()
    expect(session.channels.get().channels.some(c => c.id === 'B')).toBe(true)
    expect(session.unread.get('B').unreadCount).toBe(4)
  } finally {
    session.close()
  }
})
