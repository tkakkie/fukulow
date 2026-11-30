import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import type { MessagePage, ReplyChainPage, Result, TimelinePage } from './api'
import { createSession, type SessionOptions } from './session'
import { deferred, replyPage } from './topic-test-helpers'

const generation = '00000000-0000-4000-8000-000000000515'
const nextGeneration = '00000000-0000-4000-8000-000000000516'
const b = { kind: 'channel', channelId: 'B' } as const
const t = { kind: 'topic', channelId: 'A', topicId: 'T' } as const
const anchor = { ...record(50, 'A'), reply_root_id: 'root', reply_to: 'root' }
const reply = { kind: 'reply', anchor } as const
const oldMessage = { ...record(1, 'B'), body: 'old grant' }
const freshMessage = { ...record(2, 'B'), body: 'new grant' }
const topicMessage = { ...record(1, 'A'), topic_id: 'T', body: 'Topic first page' }
const denied = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' } as const

const page = (message = freshMessage) => ok<TimelinePage>({ history_generation: generation,
  as_of_seq: message.created_seq, items: [{ kind: 'message', message }], has_more: false })

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

async function open({ listed = true, visibility = 'public', ...overrides }: Partial<SessionOptions> & {
  listed?: boolean; visibility?: 'public' | 'private'
} = {}) {
  const net = fakeNetwork()
  const options = net.options()
  const listTimeline = vi.fn(options.topicsApi!.listTimeline)
  const listTopicMessages = vi.fn(options.topicsApi!.listTopicMessages)
  const listReplyChain = vi.fn(options.repliesApi!.listReplyChain)
  const onEnded = vi.fn()
  const session = createSession({ ...options, organizationId: 'org', selfId: 'me', initialRole: 'member', onEnded,
    topicsApi: { ...options.topicsApi!, listTimeline, listTopicMessages }, repliesApi: { listReplyChain }, ...overrides })
  net.lists[0].resolve(ok({ history_generation: generation, channels: listed
    ? [channel('A'), { ...channel('B'), visibility }, channel('C')] : [channel('A'), channel('C')] }))
  net.socket.onReady()
  await settle()
  net.subscribed('A', 0)
  await settle()
  listTimeline.mockClear()
  const readsB = () => listTimeline.mock.calls.filter(([id]) => id === 'B')
  const selectB = () => session.channels.selectHint('B')
  return { session, net, listTimeline, listTopicMessages, listReplyChain, readsB, selectB, onEnded }
}

it('shares the in-flight Channel page with selection and holds it until subscribed', async () => {
  const c = await open()
  try {
    const result = deferred<Result<TimelinePage>>()
    c.listTimeline.mockReturnValueOnce(result.promise)
    const before = [...c.net.socket.sent]
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    expect(c.readsB()).toEqual([['B', { history_generation: generation }, expect.any(AbortSignal)]])
    expect(c.net.socket.sent).toEqual(before)
    expect(c.session.sync.get().channels.B?.cursor ?? null).toBeNull()
    expect(c.net.markReads).toEqual([])

    c.selectB()
    await settle()
    expect(c.readsB()).toHaveLength(1)
    expect(c.session.topics.get('B').lines).toEqual([])
    result.resolve(page())
    await settle()
    expect(c.net.socket.sent).toContainEqual({ type: 'subscribe', channel_id: 'B', after_seq: 2, history_generation: generation })
    expect(c.session.topics.get('B')).toMatchObject({ lines: [], awaitingConfirmation: true })
    expect(c.session.sync.getTimeline('B').get().messages).toEqual([])

    c.net.subscribed('B', 2)
    await settle()
    expect(c.session.topics.get('B').lines).toMatchObject([{ kind: 'message', message: freshMessage }])
    expect(c.readsB()).toHaveLength(1)
  } finally { c.session.close() }
})

it('drops a successful speculative page when the Channel subscription denies access', async () => {
  const c = await open({ visibility: 'private' })
  try {
    c.listTimeline.mockResolvedValueOnce(page(oldMessage))
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    c.selectB()
    await settle()
    c.net.event({ type: 'error', channel_id: 'B', code: 'channel_not_found' })
    await settle()
    expect(c.session.topics.get('B')).toMatchObject({ lines: [], topics: [], unavailable: true })
    expect(c.session.sync.getTimeline('B').get().messages).toEqual([])
  } finally { c.session.close() }
})

it.each([
  { label: 'private Channel non-member', role: 'member', visibility: 'private', failure: denied },
  { label: 'Guest without a public Channel grant', role: 'guest', visibility: 'public', failure: { ...denied, status: 403 } },
] as const)('discards the denial for a $label and leaves the selection to the normal read', async ({ role, visibility, failure }) => {
  const c = await open({ visibility, initialRole: role })
  try {
    c.listTimeline.mockResolvedValue(failure)
    // A stale list row can still be clicked. Neither the row nor the speculative denial authorizes a view.
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    expect(c.readsB()).toHaveLength(1)
    expect(c.session.sync.get().channels.B?.state).toBeUndefined()
    c.selectB()
    await settle()
    expect(c.readsB()).toHaveLength(2)
    expect(c.session.topics.get('B')).toMatchObject({ lines: [], unavailable: true })
  } finally { c.session.close() }
})

it('does not prefetch a Channel absent from the Guest’s accessible list', async () => {
  const c = await open({ listed: false, initialRole: 'guest' })
  try {
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    expect(c.readsB()).toHaveLength(0)
  } finally { c.session.close() }
})

it('aborts a Channel prefetch revoked while away and rejects its late response after a re-grant', async () => {
  const c = await open({ visibility: 'private' })
  try {
    const result = deferred<Result<TimelinePage>>()
    c.listTimeline.mockReturnValueOnce(result.promise)
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    const signal = c.readsB()[0][2]!
    c.net.event({ type: 'channel_access_revoked', channel_id: 'B' })
    expect(signal.aborted).toBe(true)
    expect(c.session.topics.get('B').lines).toEqual([])
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    expect(c.readsB()).toHaveLength(1)

    c.net.event({ type: 'channel_access_gained', channel_id: 'B' })
    c.net.timelines.B = page()
    c.selectB()
    await settle()
    c.net.subscribed('B', 2)
    await settle()
    result.resolve(page(oldMessage)) // Deliberately model a response already handed off before cancellation.
    await settle()
    expect(c.readsB()).toHaveLength(2)
    expect(c.session.topics.get('B').lines).toMatchObject([{ kind: 'message', message: freshMessage }])
  } finally { c.session.close() }
})

it('does not retry admission immediately when a selection has already joined the speculative GET', async () => {
  const c = await open()
  try {
    const result = deferred<Result<TimelinePage>>()
    c.listTimeline.mockReturnValueOnce(result.promise)
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    c.selectB()
    await settle()
    result.resolve({ ok: false, kind: 'network', retryAfterMs: 2_000 })
    await settle()
    expect(c.readsB()).toHaveLength(1)
    expect(c.net.subscribeCount('B')).toBe(0)
  } finally { c.session.close() }
})

it.each(['Topic', 'Reply chain'] as const)('joins the in-flight %s page without starting a second GET', async kind => {
  const c = await open()
  const topic = kind === 'Topic'
  try {
    const topicPage = deferred<Result<MessagePage>>()
    const chainPage = deferred<Result<ReplyChainPage>>()
    c.listTopicMessages.mockReturnValue(topicPage.promise)
    c.listReplyChain.mockReturnValue(chainPage.promise)
    const before = [...c.net.socket.sent]
    c.session.prefetchIntent(topic ? t : reply, 'pointer')
    await settle()
    expect(c.net.socket.sent).toEqual(before)
    expect(c.net.markReads).toEqual([])
    expect(c.session.topics.get('A').topic('T').initialized).toBe(false)
    expect(c.session.replies.get('A').anchor).toBeNull()
    const load = topic ? c.session.topics.loadTopic('A', 'T') : c.session.replies.open('A', anchor)
    await settle()
    if (topic) {
      expect(c.listTopicMessages).toHaveBeenCalledExactlyOnceWith('A', 'T', { history_generation: generation }, expect.any(AbortSignal))
      topicPage.resolve(ok({ history_generation: generation, as_of_seq: 1, messages: [topicMessage], has_more: false }))
      await load
      expect(c.session.topics.get('A').topic('T').messages).toEqual([topicMessage])
    } else {
      expect(c.listReplyChain).toHaveBeenCalledExactlyOnceWith('A', anchor.id, { history_generation: generation, after_seq: 25 }, expect.any(AbortSignal))
      const child = { ...record(51, 'A'), reply_root_id: 'root', reply_to: anchor.id }
      chainPage.resolve(ok(replyPage({ history_generation: generation, as_of_seq: 51, root_id: 'root', messages: [anchor, child], has_more: false })))
      await load
      expect(c.session.replies.get('A').messages).toEqual([anchor, child])
    }
    expect(c.session.sync.get().channels.A?.cursor).toBe(0)
  } finally { c.session.close() }
})

it('drops the speculative Topic page when a tombstone arrives before selection', async () => {
  const c = await open()
  try {
    const result = deferred<Result<MessagePage>>()
    c.listTopicMessages.mockReturnValueOnce(result.promise)
    c.session.prefetchIntent(t, 'pointer')
    await settle()
    const signal = c.listTopicMessages.mock.calls[0][3]!
    c.net.event({ type: 'message', kind: 'create', seq: 1, message: topicMessage })
    c.net.event({ type: 'message', kind: 'delete', seq: 2, message: { ...topicMessage, deleted: true, version: 2 } })
    await settle()
    expect(signal.aborted).toBe(true)
    result.resolve(ok({ history_generation: generation, as_of_seq: 1, messages: [topicMessage], has_more: false }))
    c.listTopicMessages.mockResolvedValueOnce(ok({ history_generation: generation, as_of_seq: 2, messages: [], has_more: false }))
    await c.session.topics.loadTopic('A', 'T')
    expect(c.listTopicMessages).toHaveBeenCalledTimes(2)
    expect(c.session.topics.get('A').topic('T').messages).toEqual([
      expect.objectContaining({ id: topicMessage.id, deleted: true, version: 2 }),
    ])
    expect(c.session.topics.get('A').topic('T').messages[0].body).toBeUndefined()
  } finally { c.session.close() }
})

it.each(['Topic', 'Reply chain'] as const)('fences a joined %s page revoked before its response', async kind => {
  const c = await open()
  const topic = kind === 'Topic'
  try {
    const topicPage = deferred<Result<MessagePage>>()
    const chainPage = deferred<Result<ReplyChainPage>>()
    c.listTopicMessages.mockReturnValueOnce(topicPage.promise)
    c.listReplyChain.mockReturnValueOnce(chainPage.promise)
    c.session.prefetchIntent(topic ? t : reply, 'pointer')
    await settle()
    const signal = topic ? c.listTopicMessages.mock.calls[0][3] : c.listReplyChain.mock.calls[0][3]
    const opening = topic ? c.session.topics.loadTopic('A', 'T') : c.session.replies.open('A', anchor)
    c.net.event({ type: 'channel_access_revoked', channel_id: 'A' })
    expect(signal?.aborted).toBe(true)
    topicPage.resolve(ok({ history_generation: generation, as_of_seq: 1, messages: [topicMessage], has_more: false }))
    chainPage.resolve(ok(replyPage({ history_generation: generation, as_of_seq: 50, root_id: 'root', messages: [anchor], has_more: false })))
    await opening
    expect(c.listTopicMessages).toHaveBeenCalledTimes(topic ? 1 : 0)
    expect(c.listReplyChain).toHaveBeenCalledTimes(topic ? 0 : 1)
    expect(c.session.topics.get('A').topic('T').messages).toEqual([])
    expect(c.session.replies.get('A').messages).toEqual([])
  } finally { c.session.close() }
})

it.each(['Organization unavailable', 'Session ended', 'history generation changed', 'activity resets'] as const)('aborts and fences a late page when %s', async boundary => {
  const c = await open()
  try {
    const result = deferred<Result<TimelinePage>>()
    c.listTimeline.mockReturnValueOnce(result.promise)
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    const signal = c.readsB()[0][2]!
    switch (boundary) {
      case 'Organization unavailable': c.net.socket.onClose(4003); break
      case 'Session ended': c.net.socket.onClose(4001); break
      case 'history generation changed':
        c.session.sync.observeHistoryResult({ kind: 'success', generation: nextGeneration }, c.session.sync.historyIssue(), 'current')
        break
      case 'activity resets': c.net.event({ type: 'activity_reset' }); break
    }
    expect(signal.aborted).toBe(true)
    result.resolve(page(oldMessage))
    await settle()
    expect(c.session.topics.get('B').lines).toEqual([])
    expect(c.readsB()).toHaveLength(1)
    if (boundary === 'Session ended') expect(c.onEnded).toHaveBeenCalledOnce()
  } finally { c.session.close() }
})

it('cancels on Account Session teardown and ignores a late 401 from that Session', async () => {
  const account = new AbortController()
  const c = await open({ accountSignal: account.signal })
  try {
    const result = deferred<Result<TimelinePage>>()
    c.listTimeline.mockReturnValueOnce(result.promise)
    c.session.prefetchIntent(b, 'pointer')
    await settle()
    const signal = c.readsB()[0][2]
    account.abort()
    expect(signal?.aborted).toBe(true)
    result.resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(c.onEnded).not.toHaveBeenCalled()
  } finally { c.session.close() }
})

it('an Organization switch fences a late page for the same Channel ID in the next Organization', async () => {
  const account = new AbortController()
  const first = await open({ accountSignal: account.signal })
  const result = deferred<Result<TimelinePage>>()
  first.listTimeline.mockReturnValueOnce(result.promise)
  first.session.prefetchIntent(b, 'pointer')
  await settle()
  const signal = first.readsB()[0][2]!
  first.session.close()
  const second = await open({ organizationId: 'other', accountSignal: account.signal })
  try {
    expect(signal.aborted).toBe(true)
    expect(account.signal.aborted).toBe(false)
    second.net.timelines.B = page()
    second.selectB()
    await settle()
    result.resolve(page(oldMessage))
    second.net.subscribed('B', 2)
    await settle()
    expect(first.session.topics.get('B').lines).toEqual([])
    expect(second.session.topics.get('B').lines).toMatchObject([{ kind: 'message', message: freshMessage }])
  } finally { second.session.close() }
})
