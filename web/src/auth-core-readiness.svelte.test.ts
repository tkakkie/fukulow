import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { channelsAdapter } from './channels.svelte'
import { createSession } from './session'
import type { ChannelList, Result, TimelinePage } from './api'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { sessionEndedMessage } from './auth'
import { deferred, identity, stack } from './auth-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('sync controllers wait for the core, REST reads do not (#466)', () => {
  const restored = () => vi.fn(async () => ({ screen: 'app' as const, identity: identity('owner') }))
  const generation = '00000000-0000-4000-8000-000000000515'
  const list = (id: string, historyGeneration = generation) => ok<ChannelList>({
    history_generation: historyGeneration,
    channels: [{ ...channel(id), history_generation: historyGeneration, as_of_seq: 0, read_seq: 0,
      unread_count: 0, main_unread_count: 0, mention_unread_count: 0, main_mention_unread_count: 0 }],
  })
  it('reads the Organization while the core loads and opens exactly one session once it is ready', async () => {
    const core = deferred<void>()
    const readInitialChannels = vi.fn(async () => list('initial'))
    const s = stack({ restore: restored(), coreReady: () => core.promise, readInitialChannels })
    const loading = s.auth.load()
    await settle()
    expect(s.deps.getOrganization).toHaveBeenCalledOnce()
    expect(readInitialChannels).toHaveBeenCalledExactlyOnceWith('o', expect.any(AbortSignal))
    expect(s.nets).toHaveLength(0)
    expect(s.auth.session).toBeNull()
    expect(s.auth.organizationStatus).toBe('loading')
    core.resolve(); await loading; await settle()
    expect(s.nets).toHaveLength(1)
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.nets[0].socket.closed).toBe(false)
    expect(s.sessions[0].channels.get().channels.map(c => c.id)).toEqual(['initial'])
    expect(s.nets[0].lists).toHaveLength(0)
  })
  it.each([
    { order: 'activity_ready arrives while the connect-edge refresh is in flight', mode: 'in-flight' as const },
    { order: 'activity_ready arrives after the connect-edge refresh is accepted', mode: 'accepted' as const },
    { order: 'activity_ready arrives before the connect-edge refresh starts', mode: 'before' as const },
  ])('bounds startup Channel list reads to at most 2 when $order', async ({ mode }) => {
    const core = deferred<void>()
    // An empty list isolates startup and socket refreshes from Channel selection and history reads.
    const channels = ok<ChannelList>({ history_generation: generation, channels: [] })
    const reads = vi.fn(async () => channels)
    const net = fakeNetwork()
    const options = net.options()
    const s = stack({
      restore: restored(), coreReady: () => core.promise, readInitialChannels: reads,
      openSession(selfId, onEnded, organizationId, _drafts, _onIdentity, initialRole, accountSignal, initialCanCreateChannels, initialChannels) {
        const session = createSession({
          ...options, selfId, onEnded, organizationId, initialRole, accountSignal, initialCanCreateChannels, initialChannels,
          // Exercise the production path where Unread refreshes the Channel list through the activity target.
          channelsApi: undefined, unreadApi: { ...options.unreadApi!, listChannels: reads },
          sync: { ...options.sync, random: () => 0.5 },
        })
        return {
          channels: channelsAdapter(session.channels, session.channelCreation), sync: syncAdapter(session.sync),
          topics: id => topicsAdapter(session.topics, id), close: session.close,
        }
      },
    })
    try {
      const loading = s.auth.load()
      await settle()
      expect(reads).toHaveBeenCalledOnce()
      core.resolve(); await loading; await settle()
      await vi.advanceTimersByTimeAsync(100)

      const refresh = deferred<typeof channels>()
      reads.mockReturnValueOnce(refresh.promise)
      net.socket.onReady()
      if (mode !== 'before') await settle()
      if (mode === 'accepted') { refresh.resolve(channels); await settle() }
      net.event({ type: 'activity_ready' })
      if (mode !== 'accepted') refresh.resolve(channels)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reads).toHaveBeenCalledTimes(2)
    } finally { await s.auth.signOut() }
  })
  it('retains post-connect unwatched baselines across covered activity_ready and refetches on reconnect', async () => {
    const core = deferred<void>()
    const makeList = (asOfSeq: number, unreadCount: number) => ok<ChannelList>({
      history_generation: generation,
      channels: [
        { ...channel('watched'), history_generation: generation, as_of_seq: asOfSeq, read_seq: 0,
          unread_count: 0, main_unread_count: 0, mention_unread_count: 0, main_mention_unread_count: 0 },
        { ...channel('unwatched'), history_generation: generation, as_of_seq: asOfSeq, read_seq: 2,
          unread_count: unreadCount, main_unread_count: unreadCount, mention_unread_count: 0, main_mention_unread_count: 0 },
      ],
    })
    let phase: 'initial' | 'postConnect' | 'reconnected' = 'initial'
    const reads = vi.fn(async (): Promise<Result<ChannelList>> => phase === 'initial'
      ? makeList(2, 0) : phase === 'postConnect' ? makeList(5, 3) : makeList(8, 6))
    const net = fakeNetwork()
    const options = net.options()
    let sessionRef!: ReturnType<typeof createSession>
    const s = stack({
      restore: restored(), coreReady: () => core.promise, readInitialChannels: reads,
      openSession(selfId, onEnded, organizationId, _drafts, _onIdentity, initialRole, accountSignal, initialCanCreateChannels, initialChannels) {
        sessionRef = createSession({
          ...options, selfId, onEnded, organizationId, initialRole, accountSignal, initialCanCreateChannels, initialChannels,
          channelsApi: undefined, unreadApi: { ...options.unreadApi!, listChannels: reads },
          sync: { ...options.sync, random: () => 0.5 },
        })
        return {
          channels: channelsAdapter(sessionRef.channels, sessionRef.channelCreation), sync: syncAdapter(sessionRef.sync),
          topics: id => topicsAdapter(sessionRef.topics, id), close: sessionRef.close,
        }
      },
    })
    try {
      const loading = s.auth.load()
      await settle()
      core.resolve(); await loading; await settle()
      await vi.advanceTimersByTimeAsync(1_000)

      phase = 'postConnect'
      expect(reads).toHaveBeenCalledOnce()
      net.socket.onReady()
      await settle()
      expect(reads).toHaveBeenCalledTimes(2)
      net.event({ type: 'activity_ready' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reads).toHaveBeenCalledTimes(2)
      expect(sessionRef.unread.get('unwatched').unreadCount).toBe(3)

      phase = 'reconnected'
      net.socket.onClose(1006)
      await vi.advanceTimersByTimeAsync(2_000)
      net.socket.onReady()
      net.event({ type: 'activity_ready' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(reads).toHaveBeenCalledTimes(3)
      expect(sessionRef.unread.get('unwatched').unreadCount).toBe(6)
    } finally { await s.auth.signOut() }
  })
  it.each([
    { order: 'Workspace selects target after initial list accept and bootstrap completes before socket connect', selectAfterAccept: true, bootstrapBeforeConnect: true },
    { order: 'Workspace selects target after initial list accept and socket connects before bootstrap completes', selectAfterAccept: true, bootstrapBeforeConnect: false },
    { order: 'target is hinted before initial list accept and bootstrap completes before socket connect', selectAfterAccept: false, bootstrapBeforeConnect: true },
  ])('bounds startup Channel list reads to at most 2 with a populated direct-link Channel when $order', async ({ selectAfterAccept, bootstrapBeforeConnect }) => {
    const core = deferred<void>()
    const initial = deferred<Result<ChannelList>>()
    const listResponse = ok<ChannelList>({
      history_generation: generation,
      channels: [
        { ...channel('general'), history_generation: generation, as_of_seq: 0, read_seq: 0,
          unread_count: 0, main_unread_count: 0, mention_unread_count: 0, main_mention_unread_count: 0 },
        { ...channel('target'), history_generation: generation, as_of_seq: 1, read_seq: 1,
          unread_count: 0, main_unread_count: 0, mention_unread_count: 0, main_mention_unread_count: 0 },
      ],
    })
    const reads = vi.fn(async () => listResponse).mockReturnValueOnce(initial.promise)
    const net = fakeNetwork()
    const options = net.options()
    const history = deferred<Result<TimelinePage>>()
    const listTimeline = vi.fn<NonNullable<typeof options.topicsApi>['listTimeline']>((id, query) =>
      id === 'target' ? history.promise : options.topicsApi!.listTimeline(id, query))
    let sessionRef!: ReturnType<typeof createSession>
    const s = stack({
      restore: restored(), coreReady: () => core.promise, readInitialChannels: reads,
      openSession(selfId, onEnded, organizationId, _drafts, _onIdentity, initialRole, accountSignal, initialCanCreateChannels, initialChannels) {
        sessionRef = createSession({
          ...options, selfId, onEnded, organizationId, initialRole, accountSignal, initialCanCreateChannels, initialChannels,
          channelsApi: undefined, unreadApi: { ...options.unreadApi!, listChannels: reads },
          topicsApi: { ...options.topicsApi!, listTimeline },
          sync: { ...options.sync, random: () => 0.5 },
        })
        return {
          channels: channelsAdapter(sessionRef.channels, sessionRef.channelCreation), sync: syncAdapter(sessionRef.sync),
          topics: id => topicsAdapter(sessionRef.topics, id), close: sessionRef.close,
        }
      },
    })
    try {
      const loading = s.auth.load()
      await settle()
      expect(reads).toHaveBeenCalledOnce()

      core.resolve(); await loading
      if (selectAfterAccept) {
        initial.resolve(listResponse)
        await settle()
        expect(sessionRef.channels.get().selectedId).toBe('general')
      } else expect(sessionRef.channels.get().status).toBe('loading')
      sessionRef.channels.selectHint('target')
      void sessionRef.unread.enter({ channel: 'target', topicId: null })
      if (!selectAfterAccept) initial.resolve(listResponse)
      await settle()
      expect(listTimeline).toHaveBeenCalledWith('target', expect.any(Object))
      const target = () => sessionRef.sync.get().channels.target
      expect(target().cursor).toBeNull()

      const bootstrapPage = ok<TimelinePage>({
        authors: { identities: [] },
        history_generation: generation,
        as_of_seq: 1,
        observed_seq: 1,
        items: [{ kind: 'message', message: record(1, 'target') }],
        has_more: false,
      })
      if (bootstrapBeforeConnect) {
        history.resolve(bootstrapPage)
        await settle()
        expect(target().cursor).toBe(1)
        expect(sessionRef.sync.get().connected).toBe(false)
        await vi.advanceTimersByTimeAsync(250)
        net.socket.onReady()
        await settle()
        net.event({ type: 'activity_ready' })
      } else {
        net.socket.onReady()
        await settle()
        net.event({ type: 'activity_ready' })
        await settle()
        expect(target().cursor).toBeNull()
        expect(sessionRef.sync.get().connected).toBe(true)
        history.resolve(bootstrapPage)
      }
      await vi.advanceTimersByTimeAsync(1_000)
      expect(target().cursor).toBe(1)
      expect(reads).toHaveBeenCalledTimes(2)
    } finally { await s.auth.signOut() }
  })
  it('never opens a session when the core fails to load', async () => {
    const core = deferred<void>()
    const channels = deferred<Result<ChannelList>>()
    const readInitialChannels = vi.fn(() => channels.promise)
    const s = stack({ restore: restored(), coreReady: () => core.promise, readInitialChannels })
    const loading = s.auth.load()
    await settle()
    expect(s.deps.getOrganization).toHaveBeenCalledOnce()
    expect(readInitialChannels).toHaveBeenCalledOnce()
    core.reject(new Error('invalid wasm'))
    await loading
    channels.resolve(list('late'))
    await settle()
    expect(s.nets).toHaveLength(0)
    expect(s.auth.session).toBeNull()
  })
  it('a switch or sign-out while the core loads leaves at most the latest selection, opened once', async () => {
    const core = deferred<void>()
    const stale = deferred<Result<ChannelList>>()
    const readInitialChannels = vi.fn(async (id: string) => id === 'o' ? stale.promise : list('current'))
    const s = stack({ restore: restored(), coreReady: () => core.promise, readInitialChannels })
    const first = s.auth.load()
    await settle()
    const second = s.auth.selectOrganization('other')
    await settle()
    expect(readInitialChannels.mock.calls).toEqual([['o', expect.any(AbortSignal)], ['other', expect.any(AbortSignal)]])
    core.resolve(); await first; await second; await settle()
    stale.resolve(list('stale')); await settle()
    expect(s.nets).toHaveLength(1)
    expect(s.auth.selectedOrganizationId).toBe('other')
    expect(s.sessions[0].channels.get().channels.map(c => c.id)).toEqual(['current'])
    expect(await s.auth.signOut()).toBe(true)

    const late = deferred<void>()
    const t = stack({ restore: restored(), coreReady: () => late.promise })
    const pending = t.auth.load()
    await settle()
    expect(await t.auth.signOut()).toBe(true)
    late.resolve(); await pending; await settle()
    expect(t.nets).toHaveLength(0)
    expect(t.auth.session).toBeNull()
  })

  it('a Channel list 401 from a superseded Organization ends the Account Session before the core is ready', async () => {
    const core = deferred<void>()
    const channels = deferred<Result<ChannelList>>()
    const readInitialChannels = vi.fn(async (id: string) => id === 'o' ? channels.promise : list('current'))
    const s = stack({ restore: restored(), coreReady: () => core.promise, readInitialChannels })
    const first = s.auth.load()
    await settle()
    const second = s.auth.selectOrganization('other')
    await settle()
    channels.resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view).toEqual({ screen: 'signin', notice: sessionEndedMessage })
    core.resolve(); await first; await second
    expect(s.nets).toHaveLength(0)
  })

  it('a pending initial list cannot supersede the core’s known history generation', async () => {
    const core = deferred<void>()
    const channels = deferred<Result<ChannelList>>()
    const s = stack({ restore: restored(), coreReady: () => core.promise, readInitialChannels: () => channels.promise })
    const loading = s.auth.load()
    await settle()
    core.resolve(); await loading; await settle()
    const session = s.sessions[0], net = s.nets[0]
    expect(net.lists).toHaveLength(0)

    expect(session.sync.get().historyGeneration).toBe(generation)
    channels.resolve(list('stale', '00000000-0000-4000-8000-000000000516')); await settle()
    expect(session.sync.get().historyGeneration).toBe(generation)
    expect(session.channels.get().channels).toEqual([])
    expect(net.lists).toHaveLength(1)
    net.lists[0].resolve(list('current')); await settle()
    expect(session.channels.get().channels.map(c => c.id)).toEqual(['current'])
  })
})
