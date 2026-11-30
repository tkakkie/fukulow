import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { listReplyChain, listTopicMessages, type Message, type MessagePage, type ReplyChainPage, type Result, type TimelinePage } from './api'
import { createAuthors } from './authors'
import { createIntentPrefetch } from './intent-prefetch'
import { createReplies } from './replies'
import { createSession, type SessionOptions } from './session'
import { deferred, replyPage } from './topic-test-helpers'
import { createTopics } from './topics'
import { watchWorkspaceAuthors } from './workspace-authors'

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

async function open({ listed = true, visibility = 'public', confirm = true, ...overrides }: Partial<SessionOptions> & {
  listed?: boolean; visibility?: 'public' | 'private'; confirm?: boolean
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
  if (confirm) {
    net.subscribed('A', 0)
    await settle()
  }
  listTimeline.mockClear()
  const readsB = () => listTimeline.mock.calls.filter(([id]) => id === 'B')
  const selectB = () => session.channels.selectHint('B')
  return { session, net, listTimeline, listTopicMessages, listReplyChain, readsB, selectB, onEnded }
}

const projections = ['Topic', 'Reply chain'] as const

it.each([
  { condition: 'disconnected', blocked: { connected: false } },
  { condition: 'sync is not running', blocked: { running: false } },
  { condition: 'the Organization is unavailable', blocked: { organization: 'unavailable' } },
] as const)('does not start Topic or Reply chain prefetch when $condition', async ({ blocked }) => {
  const c = await open()
  const state = c.session.sync.get()
  // Change one gate input while preserving the confirmed subscription.
  const sync = { ...c.session.sync, get: () => ({ ...state, ...blocked }) }
  const options = c.net.options()
  const topicsApi = { ...options.topicsApi!, listTopicMessages: c.listTopicMessages }
  const repliesApi = { listReplyChain: c.listReplyChain }
  const pool = createIntentPrefetch(vi.fn())
  const topics = createTopics(sync, { api: topicsApi, intent: { pool, api: topicsApi } })
  const replies = createReplies(sync, { api: repliesApi, intent: { pool, api: repliesApi } })
  try {
    expect(state).toMatchObject({ connected: true, running: true, organization: 'available',
      historyGeneration: generation, channels: { A: { subscription: { confirmed: true } } } })
    topics.prefetch(t.channelId, t.topicId, 'pointer')
    await settle()
    expect(c.listTopicMessages).not.toHaveBeenCalled()

    replies.prefetch(anchor, 'pointer')
    await settle()
    expect(c.listReplyChain).not.toHaveBeenCalled()
  } finally {
    pool.discard()
    replies.close()
    topics.close()
    c.session.close()
  }
})

function projection(c: Awaited<ReturnType<typeof open>>, kind: typeof projections[number], channelId = 'A') {
  const targetAnchor = { ...anchor, channel_id: channelId }
  const topic = kind === 'Topic'
  const read = topic ? c.listTopicMessages : c.listReplyChain
  const target = topic ? { ...t, channelId } : { ...reply, anchor: targetAnchor }
  const topicView = () => c.session.topics.get(channelId).topic('T')
  const replyView = () => c.session.replies.get(channelId)
  const view = () => topic ? topicView() : replyView()
  const message = (body: string, sender: string, historyGeneration = generation): Message => ({
    ...record(51, channelId), history_generation: historyGeneration, body, sender,
    ...(topic ? { topic_id: 'T' } : { reply_root_id: 'root', reply_to: targetAnchor.id }),
  })
  return {
    read, view, message,
    intent: () => c.session.prefetchIntent(target, 'pointer'),
    select: (historyGeneration = generation) => topic ? c.session.topics.loadTopic(channelId, 'T')
      : c.session.replies.open(channelId, { ...targetAnchor, history_generation: historyGeneration }),
    page: (m: Message) => ok(replyPage({
      history_generation: m.history_generation, as_of_seq: 51, root_id: 'root',
      messages: [m], has_more: false,
    })),
    expectFresh: (m: Message) => {
      expect(view().messages).toEqual(topic ? [m] : [{ ...targetAnchor, history_generation: m.history_generation }, m])
    },
    watchAuthors: (authors: ReturnType<typeof createAuthors>) => watchWorkspaceAuthors({
      topicLines: c.session.topics.get(channelId).lines,
      timelineMessages: () => c.session.sync.getTimeline(channelId).get().messages,
      topicId: () => topic ? 'T' : null,
      routedTopicMessages: () => topicView().messages,
      replyMessages: () => replyView().messages,
      replyAnchor: () => replyView().anchor,
      searchMessages: () => undefined,
      searchLines: () => undefined,
      isSearchOpen: () => false,
      searchHits: () => undefined,
      authors: () => authors,
      selectedId: () => channelId,
    }),
  }
}

describe.each(projections)('%s prefetch safety', kind => {
  it.each([
    { status: 403, error: 'forbidden' },
    { status: 404, error: 'channel_not_found' },
  ])('discards a $status denial and leaves no view after the authorized read is denied', async ({ status, error }) => {
    const c = await open()
    try {
      const p = projection(c, kind)
      const deniedRead = deferred<Result<ReplyChainPage>>()
      p.read.mockReturnValueOnce(deniedRead.promise)
      p.read.mockResolvedValueOnce({ ok: false, kind: 'http', status, error })
      p.intent()
      await settle()
      expect(p.read).toHaveBeenCalledOnce()
      expect(p.view().messages).toEqual([])
      const opening = p.select()
      deniedRead.resolve({ ok: false, kind: 'http', status, error })
      await opening
      await settle()
      expect(p.read).toHaveBeenCalledTimes(2)
      expect(p.view().messages).toEqual([])
      expect(c.session.topics.get('A').unavailable).toBe(true)
    } finally { c.session.close() }
  })

  it('bounds a Guest to the confirmed granted Channel', async () => {
    const c = await open({ listed: false, initialRole: 'guest', confirm: false })
    try {
      const ungranted = projection(c, kind, 'B')
      ungranted.intent()
      await settle()
      expect(ungranted.read).not.toHaveBeenCalled()
      expect(ungranted.view().messages).toEqual([])

      const granted = projection(c, kind)
      granted.intent()
      await settle()
      expect(granted.read).not.toHaveBeenCalled()
      c.net.subscribed('A', 0)
      await settle()
      const fresh = granted.message('granted page', 'granted-author')
      granted.read.mockResolvedValueOnce(granted.page(fresh))
      granted.intent()
      await settle()
      expect(granted.read).toHaveBeenCalledExactlyOnceWith('A', expect.any(String), expect.any(Object), expect.any(AbortSignal))
      expect(granted.view().messages).toEqual([])
      await granted.select()
      granted.expectFresh(fresh)
      expect(granted.read).toHaveBeenCalledOnce()
    } finally { c.session.close() }
  })

  it('aborts on revocation and reads a fresh page after a re-grant', async () => {
    const c = await open()
    try {
      const p = projection(c, kind)
      const pending = deferred<Result<ReplyChainPage>>()
      const stale = p.message('revoked page', 'revoked-author')
      const fresh = p.message('re-granted page', 'current-author')
      p.read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(p.page(fresh))
      p.intent()
      await settle()
      const signal = p.read.mock.calls[0][3]!
      c.net.event({ type: 'channel_access_revoked', channel_id: 'A' })
      expect(signal.aborted).toBe(true)
      p.intent()
      await settle()
      expect(p.read).toHaveBeenCalledOnce()
      expect(p.view().messages).toEqual([])

      c.net.event({ type: 'channel_access_gained', channel_id: 'A' })
      c.session.channels.selectHint('A')
      await settle()
      c.net.subscribed('A', 0)
      await settle()
      await p.select()
      pending.resolve(p.page(stale))
      await settle()
      expect(p.read).toHaveBeenCalledTimes(2)
      p.expectFresh(fresh)
    } finally { c.session.close() }
  })

  it.each(['in-flight', 'completed'] as const)('discards the %s page across a history generation change', async state => {
    const c = await open()
    try {
      const p = projection(c, kind)
      const pending = deferred<Result<ReplyChainPage>>()
      const stale = p.message('old generation page', 'old-generation-author')
      const fresh = p.message('new generation page', 'new-generation-author', nextGeneration)
      p.read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(p.page(fresh))
      p.intent()
      await settle()
      const signal = p.read.mock.calls[0][3]!
      if (state === 'completed') { pending.resolve(p.page(stale)); await settle() }
      c.net.timelines.A = ok({ history_generation: nextGeneration, as_of_seq: 0, items: [], has_more: false })
      c.net.unreadListResult = ok({ history_generation: nextGeneration, channels: [] })
      c.net.replyCountPages.A = {
        history_generation: nextGeneration, as_of_seq: 51,
        counts: [{ message_id: fresh.id, root_id: fresh.reply_root_id ?? fresh.id, reply_count: 0 }],
      }
      c.session.sync.observeHistoryResult({ kind: 'success', generation: nextGeneration }, c.session.sync.historyIssue(), 'current')
      await settle()
      expect(signal.aborted).toBe(true)
      expect(p.view().messages).toEqual([])
      c.net.socket.onReady()
      await settle()
      c.net.lists.at(-1)!.resolve(ok({ history_generation: nextGeneration, channels: [channel('A'), channel('B'), channel('C')] }))
      await settle()
      c.net.event({ type: 'subscribed', channel_id: 'A', history_generation: nextGeneration, caught_up_seq: 0 })
      await settle()
      expect(c.session.sync.get().channels.A?.subscription?.confirmed).toBe(true)
      const epochBefore = c.session.sync.get().historyEpoch
      if (state === 'in-flight') pending.resolve(p.page(stale))
      await p.select(nextGeneration)
      await settle()
      expect(c.session.sync.get()).toMatchObject({ historyGeneration: nextGeneration, historyEpoch: epochBefore })
      expect(p.read).toHaveBeenCalledTimes(2)
      expect(p.read.mock.calls[1][2]).toMatchObject({ history_generation: nextGeneration })
      p.expectFresh(fresh)
    } finally { c.session.close() }
  })

  it.each([
    { boundary: 'Organization switch', state: 'in-flight' },
    { boundary: 'Organization switch', state: 'completed' },
    { boundary: 'Session end', state: 'in-flight' },
    { boundary: 'Session end', state: 'completed' },
  ] as const)('discards the $state page and its author on $boundary', async ({ boundary, state }) => {
    const account = new AbortController()
    const first = await open({ accountSignal: account.signal })
    const lookupAuthors = vi.fn<typeof import('./api').lookupAuthors>(async (_org, { ids }) => ok({
      identities: ids.map(id => ({ id, name: id, deactivated: false })),
    }))
    const firstAuthors = createAuthors('org', vi.fn(), vi.fn(), lookupAuthors)
    const nextOrg = boundary === 'Organization switch' ? 'other' : 'org'
    const nextAuthors = createAuthors(nextOrg, vi.fn(), vi.fn(), lookupAuthors)
    try {
      const previous = projection(first, kind)
      const pending = deferred<Result<ReplyChainPage>>()
      const stale = previous.message('previous page', 'previous-author')
      previous.read.mockReturnValueOnce(pending.promise)
      previous.intent()
      await settle()
      const signal = previous.read.mock.calls[0][3]!
      if (state === 'completed') { pending.resolve(previous.page(stale)); await settle() }
      previous.watchAuthors(firstAuthors)
      await settle()
      expect(previous.view().messages).toEqual([])
      expect(lookupAuthors).not.toHaveBeenCalled()

      if (boundary === 'Organization switch') {
        first.session.close()
        expect(account.signal.aborted).toBe(false)
      } else {
        first.net.socket.onClose(4001)
        expect(first.onEnded).toHaveBeenCalledOnce()
        expect(signal.aborted).toBe(true)
        account.abort()
      }
      expect(signal.aborted).toBe(true)
      const second = await open({ organizationId: nextOrg,
        accountSignal: boundary === 'Organization switch' ? account.signal : new AbortController().signal })
      try {
        const next = projection(second, kind)
        const fresh = next.message('replacement page', 'replacement-author')
        next.read.mockResolvedValueOnce(next.page(fresh))
        const opening = next.select()
        if (state === 'in-flight') pending.resolve(previous.page(stale))
        await opening
        await settle()
        previous.watchAuthors(firstAuthors)
        next.watchAuthors(nextAuthors)
        await settle()
        expect(previous.read).toHaveBeenCalledOnce()
        expect(previous.view().messages).toEqual([])
        expect(next.read).toHaveBeenCalledOnce()
        next.expectFresh(fresh)
        expect(lookupAuthors.mock.calls.flatMap(([, { ids }]) => ids)).not.toContain(stale.sender)
        expect(nextAuthors.get().has(fresh.sender)).toBe(true)
        expect(firstAuthors.get().has(stale.sender)).toBe(false)
        expect(nextAuthors.get().has(stale.sender)).toBe(false)
      } finally { second.session.close() }
    } finally { firstAuthors.close(); nextAuthors.close(); first.session.close() }
  })

  it('backs off for 1 s after a 503 without Retry-After', async () => {
    const c = await open()
    try {
      const p = projection(c, kind)
      const fetcher = vi.fn<typeof fetch>(async () => new Response('Service Unavailable', { status: 503 }))
      p.read.mockImplementationOnce((channel, id, query, signal) => kind === 'Topic'
        ? listTopicMessages('org', channel, id, query, fetcher, signal)
        : listReplyChain('org', channel, id, query, fetcher, signal))
      p.intent()
      await settle()
      expect(p.read).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(999)
      p.intent()
      await settle()
      expect(p.read).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      expect(p.read).toHaveBeenCalledOnce()
      p.intent()
      await settle()
      expect(p.read).toHaveBeenCalledTimes(2)
    } finally { c.session.close() }
  })
})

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
