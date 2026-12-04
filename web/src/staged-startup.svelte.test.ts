import { flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { getInitialTimeline, getStartupChannels, CHANNEL_READ_ID_HEADER, type ChannelList, type DmChanges, type Identity, type InitialTimelineResponse, type Result, type TimelinePage } from './api'
import type { StartupResponse } from './api-schema'
import { sessionEndedMessage } from './auth'
import { createAuth, type AuthDeps } from './auth.svelte'
import { CHANNEL_READ_MARK, STARTUP_MARKS } from './channels'
import { channelsAdapter } from './channels.svelte'
import { dmsAdapter } from './dms.svelte'
import { dm } from './dm-test-helpers'
import { createNavigation, type NavigationBrowser } from './navigation'
import { createPassiveLatency } from './passive-latency'
import { createSession } from './session'
import { installMiniDom, queryFirst } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import { deferred } from './topic-test-helpers'
import { topicsAdapter } from './topics.svelte'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom({ observers: true, initialScrollHeight: 600, initialClientHeight: 300 })
const generation = record(1, 'A').history_generation
const rotated = '00000000-0000-4000-8000-000000001367'
const body = 'Message from the initial Timeline'
const watermark = 7
const organization: Identity['organization'] = { organization_id: 'o', name: 'Acme', capabilities: {
  can_create_channels: { allowed: false }, can_invite: { allowed: false },
  can_manage_roles: { allowed: false }, can_deactivate_members: { allowed: false },
} }
const nextOrganization = { ...organization, organization_id: 'other', name: 'Other Organization' }
const member: Identity['member'] = { id: 'me', role: 'member', name: 'Reader' }
const identity = ok<Identity>({ member, organization })
const network = { ok: false, kind: 'network' } as const
const denied = (status: number, error: string) => ({ ok: false, kind: 'http', status, error } as const)
const list = (ids: string[], gen = generation, readSeq = watermark): ChannelList => ({
  history_generation: gen,
  channels: ids.map(id => ({
    ...channel(id, `Channel ${id}`), history_generation: gen, as_of_seq: watermark, read_seq: readSeq,
    unread_count: Number(readSeq < watermark), main_unread_count: Number(readSeq < watermark), mention_unread_count: 0, main_mention_unread_count: 0,
  })),
})
const listOnly = (ids: string[], gen = generation, readSeq = watermark) => ok<StartupResponse>({ channel_list: list(ids, gen, readSeq), timeline: null })
const snapshot = (id = 'A', gen = generation, readSeq = watermark) => ok<InitialTimelineResponse>({
  timeline: {
    channel_id: id, channel: { name: `Channel ${id}`, kind: 'channel', archived: false },
    read_seq: readSeq,
    page: { history_generation: gen, as_of_seq: watermark, observed_seq: watermark, has_more: false, items: [{
      kind: 'message', message: { ...record(watermark, id), history_generation: gen, body },
    }] },
    authors: { identities: [] },
  },
})

function ownTimelineWithOlderHistory() {
  const t = snapshot('A', generation, 0)
  if (!t.ok || !t.data.timeline) throw new Error('Missing Timeline fixture')
  t.data.timeline.page.has_more = true
  t.data.timeline.page.items = [{ kind: 'message', message: { ...record(watermark, 'A'), sender: member.id, body } }]
  return t
}

function harness(route: string | null = null) {
  const location = { href: route ? `https://fukulow.invalid/o/o/c/${route}` : 'https://fukulow.invalid/' }
  const browser = Object.assign(new EventTarget(), { location, history: {
    replaceState(_state: unknown, _title: string, url: string) { location.href = new URL(url, location.href).href },
    pushState(_state: unknown, _title: string, url: string) { location.href = new URL(url, location.href).href },
  } })
  const navigation = createNavigation(browser as unknown as NavigationBrowser)
  const me = deferred<Result<Identity>>()
  const core = deferred<void>()
  const l = deferred<Result<StartupResponse>>()
  const t = deferred<Result<InitialTimelineResponse>>()
  const dmChanges = vi.fn(async (): Promise<Result<DmChanges>> => ok({ dms: [], next_cursor: 'done', caught_up: true }))
  const getOrganization = vi.fn(() => me.promise)
  const coreReady = vi.fn(() => core.promise)
  const readStartup = vi.fn<NonNullable<AuthDeps['readStartup']>>(() => l.promise)
  const readStartupTimeline = vi.fn<NonNullable<AuthDeps['readStartupTimeline']>>(() => t.promise)
  const readInitialChannels = vi.fn(async () => ok(list(['A'])))
  const readInitialTimeline = vi.fn<NonNullable<AuthDeps['readInitialTimeline']>>(async (_org, id) => {
    const result = snapshot(id)
    if (!result.ok || !result.data.timeline) throw new Error('Missing Timeline fixture')
    return ok({ ...result.data.timeline.page, authors: result.data.timeline.authors })
  })
  const net = fakeNetwork()
  const options = net.options()
  const prefetchLatency = createPassiveLatency()
  const listChannels = vi.fn<NonNullable<typeof options.unreadApi>['listChannels']>(async () => ok(list(['A'])))
  const loadTimeline = vi.fn(options.topicsApi!.listTimeline)
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify(identity.ok && identity.data), { status: 200, headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetch)
  let raw: ReturnType<typeof createSession> | undefined
  const openSession = vi.fn<AuthDeps['openSession']>((selfId, onEnded, organizationId, _drafts, _onIdentity,
    initialRole, accountSignal, _initialCanCreateChannels, initialChannels, initialSelection) => {
    raw = createSession({
      ...options, selfId, onEnded, organizationId, initialRole, accountSignal, initialChannels, prefetchLatency, ...initialSelection,
      sync: { ...options.sync, random: () => 0.5 }, channelsApi: undefined,
      topicsApi: { ...options.topicsApi!, listTimeline: loadTimeline },
      unreadApi: { ...options.unreadApi!, listChannels },
      dmsApi: {
        changes: dmChanges,
        list: async () => ok({ history_generation: generation, dms: [], next_cursor: null }), open: vi.fn(),
      },
    })
    const session = raw
    const unreadAdapters = new Map<string, ReturnType<typeof unreadAdapter>>()
    return {
      channels: channelsAdapter(session.channels), sync: syncAdapter(session.sync), dms: dmsAdapter(session.dms),
      topics: id => topicsAdapter(session.topics, id),
      unread(id) {
        let adapter = unreadAdapters.get(id)
        if (!adapter) unreadAdapters.set(id, adapter = unreadAdapter(session.unread, id))
        return adapter
      },
      close: session.close,
    }
  })
  const auth = createAuth({
    restore: async () => ({ screen: 'app', identity: {
      account: { id: 'reader', email: 'reader@example.com' },
      organizations: [organization, nextOrganization].map(org => ({ ...org, role: member.role })),
    } }),
    signIn: vi.fn(), signOut: async () => true, setupAndSignIn: vi.fn(),
    getOrganization, coreReady, readStartup, readStartupTimeline, readInitialChannels, readInitialTimeline, openSession,
  }, navigation)
  const loading = auth.load()
  const root = dom.doc.createElement('div')
  dom.doc.body.appendChild(root)
  let workspace: Parameters<typeof unmount>[0] | undefined
  function renderWorkspace() {
    if (auth.session && !workspace) {
      workspace = mount(Workspace, {
        target: root as unknown as Element,
        props: { session: auth.session, organization: auth.organization, navigation, resolveSenderName: id => id },
      })
    }
    flushSync()
    return root
  }
  return {
    auth, net, me, core, l, t, loading, readStartup, readStartupTimeline, readInitialChannels, readInitialTimeline,
    getOrganization, coreReady, openSession, listChannels, loadTimeline, navigation, fetch, renderWorkspace, dmChanges, prefetchLatency,
    get session() { return raw! },
    ready() { net.socket.onReady(); net.event({ type: 'activity_ready' }) },
    async close() {
      if (workspace) await unmount(workspace)
      navigation.destroy()
      await auth.signOut()
      await loading
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'visible' }))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const mark of [...Object.values(STARTUP_MARKS), CHANNEL_READ_MARK]) performance.clearMarks(mark)
})

it('reads L without a Timeline and sends only T selection parameters', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }))
  const signal = new AbortController().signal
  await getStartupChannels('o /', fetch, signal, 'ch-test')
  await getInitialTimeline('o /', {}, fetch, signal)
  await getInitialTimeline('o /', { channel_id: 'A /', history_generation: generation }, fetch, signal)
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/orgs/o%20%2F/startup?timeline=false',
    '/api/v1/orgs/o%20%2F/initial-timeline',
    `/api/v1/orgs/o%20%2F/initial-timeline?channel_id=A+%2F&history_generation=${generation}`,
  ])
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get(CHANNEL_READ_ID_HEADER)).toBe('ch-test')
})

it.each([null, 'A'])('renders and claims T before L and gates only the socket on route %s', async route => {
  const h = harness(route)
  try {
    await settle()
    for (const start of [h.getOrganization, h.coreReady, h.readStartup, h.readStartupTimeline]) expect(start).toHaveBeenCalledOnce()
    h.me.resolve(identity); h.core.resolve()
    await settle()
    expect(h.openSession).not.toHaveBeenCalled()
    h.t.resolve(snapshot())
    await h.loading; await settle()

    const host = h.renderWorkspace()
    await settle()
    expect(h.session.sync.get().channels.A).toMatchObject({ watched: true, cursor: 7 })
    expect(h.session.channels.get()).toMatchObject({ status: 'loading', selectedId: 'A', channels: [] })
    expect(queryFirst(host, 'h1')?.textContent?.trim()).toBe('Channel A')
    expect(queryFirst(host, 'article')?.textContent).toContain(body)
    expect(queryFirst(host, '.timeline-positioning')).toBeNull()
    expect(h.loadTimeline).not.toHaveBeenCalled()
    expect(h.net.sockets).toHaveLength(0)
    expect(h.listChannels).not.toHaveBeenCalled()
    expect(performance.getEntriesByName(STARTUP_MARKS.stage1)).toHaveLength(1)
    expect(performance.getEntriesByName(STARTUP_MARKS.sessionOpen)).toHaveLength(1)
    expect(performance.getEntriesByName(STARTUP_MARKS.listVisible)).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(999)
    expect(h.net.sockets).toHaveLength(0)
    h.l.resolve(listOnly(['A']))
    await settle()
    expect(h.net.sockets).toHaveLength(1)
    expect(h.session.channels.get().status).toBe('ready')
    expect(performance.getEntriesByName(STARTUP_MARKS.listVisible)).toHaveLength(1)
    expect(h.renderWorkspace().textContent).toContain(body)
    h.net.socket.onReady()
    await settle()
    expect(performance.getEntriesByName('fukulow:startup:socket-ready')).toHaveLength(0)
    h.net.event({ type: 'activity_ready' })
    await vi.advanceTimersByTimeAsync(500)
    expect(performance.getEntriesByName('fukulow:startup:socket-ready')).toHaveLength(1)
    expect(h.net.socket.sent).toContainEqual({ type: 'subscribe', channel_id: 'A', after_seq: 7, history_generation: generation })
    expect(h.listChannels).toHaveBeenCalledOnce()
    expect(h.readInitialChannels).not.toHaveBeenCalled()
    expect(performance.getEntriesByName(STARTUP_MARKS.listSuperseded)).toHaveLength(0)

    h.net.socket.onClose(1001)
    await vi.advanceTimersByTimeAsync(500)
    expect(h.net.sockets).toHaveLength(2)
    h.ready()
    await settle()
    expect(performance.getEntriesByName('fukulow:startup:socket-ready')).toHaveLength(1)
  } finally { await h.close() }
})

it('uses staged T for the startup Channel and one confirmed intent read for the next Channel', async () => {
  const h = harness('A')
  try {
    h.listChannels.mockResolvedValue(ok(list(['A', 'B'])))
    h.l.resolve(listOnly(['A', 'B'])); h.t.resolve(snapshot()); h.core.resolve()
    await settle()
    expect(h.openSession).not.toHaveBeenCalled()
    h.me.resolve(identity)
    await h.loading; await settle()
    h.ready()
    h.net.subscribed('A', watermark)
    await settle()
    for (let i = 0; i < 3; i++) h.prefetchLatency.observe(h.prefetchLatency.epoch, performance.now(), 80)
    expect(h.session.prefetchChannel('A')).toBeUndefined()
    expect(h.readStartupTimeline).toHaveBeenCalledOnce()
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline).not.toHaveBeenCalled()

    const page = deferred<Result<TimelinePage>>()
    h.loadTimeline.mockReturnValueOnce(page.promise)
    expect(h.session.prefetchChannel('B')).toBeTypeOf('function')
    h.session.channels.select('B')
    expect(h.net.subscribeCount('B')).toBe(0)
    const t = snapshot('B')
    if (!t.ok || !t.data.timeline) throw new Error('Missing Timeline fixture')
    page.resolve(ok({ ...t.data.timeline.page, authors: t.data.timeline.authors }))
    await settle()
    expect(h.loadTimeline.mock.calls.map(([id, , , reason]) => [id, reason])).toEqual([['B', 'speculative']])
    expect(h.net.subscribeCount('B')).toBe(1)
    expect(h.session.topics.get('B').lines).toEqual([])
    h.net.subscribed('B', watermark)
    await settle()
    expect(h.session.topics.get('B').lines).toHaveLength(1)
    expect(h.readStartupTimeline).toHaveBeenCalledOnce()
    expect(h.loadTimeline).toHaveBeenCalledOnce()
  } finally { await h.close() }
})

it('enters C9 for a scoped T denial while L is pending', async () => {
  const h = harness('A')
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(denied(404, 'channel not found'))
    await h.loading; await settle()
    const host = h.renderWorkspace()

    expect(h.session.channels.get().status).toBe('loading')
    expect(h.net.sockets).toHaveLength(0)
    expect(h.session.sync.get().channels.A).toMatchObject({ watched: true, state: 'unavailable' })
    expect(host.textContent).toContain('このチャンネルは利用できません')
    expect(host.textContent).not.toContain('再試行')
    expect(h.loadTimeline).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('does not render Channel controls for a staged DM awaiting peer discovery', async () => {
  const h = harness('D?panel=members')
  const peer = dm('D').peer
  h.dmChanges.mockResolvedValue(ok({ dms: [{ id: 'D', kind: 'dm', peer }], next_cursor: 'done', caught_up: true }))
  try {
    const result = snapshot('D')
    if (!result.ok || !result.data.timeline) throw new Error('Missing Timeline fixture')
    result.data.timeline.channel = { kind: 'dm', name: null, archived: false }
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(result)
    await h.loading; await settle()
    const host = h.renderWorkspace()

    expect(h.session.sync.get().channels.D).toMatchObject({ watched: true, cursor: watermark })
    expect(h.session.dms.get().rows).toEqual([])
    expect(Boolean(host.querySelector('aside'))).toBe(false)
    expect(Boolean(host.querySelector('main textarea'))).toBe(false)
    expect(host.querySelector('main h1')?.textContent.trim()).toBe('ダイレクトメッセージ')
    expect(host.querySelector('.workspace')?.getAttribute('data-mobile-level')).toBe('view')

    h.l.resolve(listOnly(['A']))
    await settle()
    expect(Boolean(h.renderWorkspace().querySelector('main textarea'))).toBe(false)

    h.ready()
    await vi.advanceTimersByTimeAsync(500)
    expect(h.session.dms.get().rows[0]?.identity.peer).toEqual(peer)
    expect(h.renderWorkspace().querySelector('main h1')?.textContent.trim()).toBe(peer.name)
    expect(Boolean(host.querySelector('main textarea'))).toBe(true)
    expect(Boolean(host.querySelector('aside'))).toBe(false)
  } finally { await h.close() }
})

it('positions at the first Unread from T before L and keeps the visit in place when L agrees', async () => {
  const h = harness('A')
  try {
    const readSeq = watermark - 1
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot('A', generation, readSeq))
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()

    const entry = h.session.unread.get('A').entry
    const messageId = record(watermark, 'A').id
    const marker = () => host.querySelector(`[data-message-id="${messageId}"] [data-read-marker="true"]`)
    const scroll = host.querySelector('.timeline-scroll')!
    expect(h.session.channels.get().status).toBe('loading')
    expect(entry).toMatchObject({ boundary: readSeq, firstUnread: { created_seq: watermark }, needsOlder: false })
    expect(h.session.unread.get('A').main.unreadCount).toBeNull()
    expect(marker()?.textContent.trim()).toBe('未読')
    expect(scroll.scrollTop).toBeLessThan(scroll.scrollHeight)
    expect(host.querySelector('.timeline-positioning')).toBeNull()

    scroll.scrollTop = 120
    h.l.resolve(listOnly(['A'], generation, readSeq))
    await settle()
    const channel = h.session.channels.get().channels[0]
    expect(channel).toMatchObject({ read_seq: readSeq })
    expect(h.session.unread.get('A').entry?.id).toBe(entry?.id)
    expect(h.session.unread.get('A').entry).toEqual(entry)
    expect(marker()?.textContent.trim()).toBe('未読')
    expect(scroll.scrollTop).toBe(120)
  } finally { await h.close() }
})

it('reports newer Timeline rows after the positioned T marker leaves the window during list recovery', async () => {
  const h = harness('A')
  try {
    const readSeq = watermark - 1
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot('A', generation, readSeq))
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()
    expect(host.querySelector('[data-read-marker="true"]')).not.toBeNull()

    h.l.resolve(listOnly(['A'], generation, readSeq))
    await settle()
    const unread = h.session.unread
    const visit = unread.get('A').entry
    expect(visit).toMatchObject({ boundary: readSeq, unreadAtEntry: null })
    expect(h.net.markReads.at(-1)?.body.read_seq).toBe(watermark)

    // An in-flight list can settle with the old read position after the mark is acknowledged.
    const stale = list(['A'], generation, readSeq)
    unread.activitySnapshot(stale.channels)
    const next = record(watermark + 1, 'A')
    h.net.timelines.A = ok({ history_generation: generation, as_of_seq: next.created_seq, observed_seq: next.created_seq, has_more: true,
      items: [{ kind: 'message', message: next }], authors: { identities: [] } })
    const presented = vi.spyOn(unread, 'presented')
    await h.session.topics.loadMainLatest('A')
    await settle()

    expect(host.querySelector('[data-read-marker="true"]')).toBeNull()
    expect(host.querySelector(`[data-message-id="${next.id}"]`)).not.toBeNull()
    expect(unread.get('A').main.unreadCount).toBeNull()
    expect(presented).toHaveBeenCalledWith(visit?.id, [next.created_seq])

    unread.activitySnapshot(stale.channels.map(row => ({ ...row, as_of_seq: next.created_seq, read_seq: watermark })))
    await settle()
    expect(h.net.markReads.at(-1)?.body.read_seq).toBe(next.created_seq)
  } finally { await h.close() }
})

it('opens pinned at the bottom without a marker when T falls back to the watermark', async () => {
  const h = harness('A')
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot())
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()

    const scroll = host.querySelector('.timeline-scroll')!
    expect(h.session.channels.get().status).toBe('loading')
    expect(h.session.unread.get('A').entry).toMatchObject({ boundary: watermark, firstUnread: null, needsOlder: false })
    expect(host.querySelector('[data-read-marker="true"]')).toBeNull()
    expect(scroll.scrollTop).toBe(scroll.scrollHeight)
    expect(host.querySelector('.timeline-positioning')).toBeNull()
  } finally { await h.close() }
})

it('keeps older history for manual paging when L proves there is no Unread in T’s snapshot', async () => {
  const h = harness('A')
  try {
    const t = snapshot('A', generation, 0)
    if (!t.ok || !t.data.timeline) throw new Error('Missing Timeline fixture')
    t.data.timeline.page.has_more = true
    t.data.timeline.page.items = [{ kind: 'message', message: { ...record(watermark, 'A'), sender: member.id, body } }]
    const channels = list(['A'])
    channels.channels[0].read_seq = 0
    h.me.resolve(identity); h.core.resolve()
    h.l.resolve(ok({ channel_list: channels, timeline: null }))
    await settle()
    h.t.resolve(t)
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()

    expect(h.session.unread.get('A').entry).toMatchObject({ boundary: 0, firstUnread: null, needsOlder: false })
    expect(h.session.topics.get('A').main.hasMore).toBe(true)
    expect(h.loadTimeline).not.toHaveBeenCalled()
    expect(host.querySelector('[data-read-marker="true"]')).toBeNull()

    h.session.unread.activitySnapshot(channels.channels.map(row => ({ ...row, as_of_seq: watermark + 1 })))
    await settle()
    expect(h.session.unread.get('A').entry?.needsOlder).toBe(false)
    expect(h.loadTimeline).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('shows T without a Skeleton or older read before L confirms zero main Unread at W+1', async () => {
  const h = harness('A')
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(ownTimelineWithOlderHistory())
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()

    const entry = h.session.unread.get('A').entry
    const timeline = host.querySelector('.timeline-section')!
    expect(h.session.channels.get().status).toBe('loading')
    expect(entry).toMatchObject({ boundary: 0, unreadAtEntry: null, firstUnread: null, needsOlder: true })
    expect(timeline.querySelector('article')?.textContent).toContain(body)
    expect(timeline.querySelector('.ui-skeleton')).toBeNull()
    expect(h.loadTimeline).not.toHaveBeenCalled()
    expect(h.net.history).toEqual([])

    const channels = list(['A'])
    Object.assign(channels.channels[0], { read_seq: 0, as_of_seq: watermark + 1 })
    h.l.resolve(ok({ channel_list: channels, timeline: null }))
    await settle()

    expect(h.session.unread.get('A')).toMatchObject({
      asOfSeq: watermark + 1, main: { unreadCount: 0 },
      entry: { id: entry?.id, boundary: 0, firstUnread: null, needsOlder: false },
    })
    expect(h.session.topics.get('A').main.hasMore).toBe(true)
    expect(host.querySelector('[data-read-marker="true"]')).toBeNull()
    expect(h.loadTimeline).not.toHaveBeenCalled()
    expect(h.net.history).toEqual([])
  } finally { await h.close() }
})

it.each([
  { readSeq: 1, mainCount: 0 },
  { readSeq: 0, mainCount: 1 },
])('keeps T’s boundary and unresolved older history when L has read_seq=$readSeq and main Unread=$mainCount', async ({ readSeq, mainCount }) => {
  const h = harness('A')
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(ownTimelineWithOlderHistory())
    await h.loading; await settle()
    h.renderWorkspace()
    await settle()
    const entry = h.session.unread.get('A').entry
    expect(entry).toMatchObject({ boundary: 0, needsOlder: true })

    const channels = list(['A'])
    Object.assign(channels.channels[0], { read_seq: readSeq, as_of_seq: watermark + 1,
      unread_count: mainCount + 1, main_unread_count: mainCount })
    h.l.resolve(ok({ channel_list: channels, timeline: null }))
    await settle()

    expect(h.session.unread.get('A')).toMatchObject({
      asOfSeq: watermark + 1, unreadCount: mainCount + 1, main: { position: readSeq, unreadCount: mainCount },
      entry: { id: entry?.id, boundary: 0, needsOlder: true },
    })
  } finally { await h.close() }
})

it('drops the unused T boundary when switching Channels and returning before L', async () => {
  const h = harness('A')
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot('A', generation, watermark - 1))
    await h.loading; await settle()
    expect(h.session.sync.get().channels.A).toMatchObject({ watched: true, cursor: watermark })
    expect(h.session.unread.get('A').entry).toBeNull()

    h.session.channels.selectHint('B')
    await settle()
    expect(h.session.sync.get().channels.A?.watched).toBe(false)
    expect(h.session.sync.get().channels.B?.watched).toBe(true)
    h.session.channels.selectHint('A')
    await settle()
    expect(h.session.sync.get().channels.A).toMatchObject({ watched: true, cursor: watermark })

    h.renderWorkspace()
    await settle()
    expect(h.session.unread.get('A').entry).toMatchObject({ boundary: null })
    h.l.resolve(listOnly(['A', 'B']))
    await settle()
    expect(h.session.unread.get('A').entry).toMatchObject({ boundary: watermark, unreadAtEntry: 0 })
  } finally { await h.close() }
})

it('clears the unused T boundary after a Move', async () => {
  const h = harness('A')
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot('A', generation, watermark - 1))
    await h.loading; await settle()
    h.l.resolve(listOnly(['A']))
    await settle()
    h.ready()
    h.net.subscribed('A', watermark)
    await settle()
    expect(h.session.unread.get('A').entry).toBeNull()

    const moveSeq = watermark + 1
    const root = record(watermark, 'A')
    const moved = { ...root, topic_id: 'T', version: moveSeq }
    h.net.pages.A = ok({ history_generation: generation, as_of_seq: moveSeq, observed_seq: moveSeq, has_more: false, messages: [moved] })
    const channels = list(['A'])
    channels.channels[0].as_of_seq = moveSeq
    h.listChannels.mockResolvedValue(ok(channels))
    h.net.event({ type: 'message', kind: 'move', channel_id: 'A', seq: moveSeq, version: moveSeq,
      history_generation: generation, operation_id: '00000000-0000-4000-8000-000000001401',
      root_id: root.id, source_topic_id: null, destination_topic_id: 'T' })
    await settle()
    expect(h.session.sync.get().channels.A).toMatchObject({ moveSeq })

    h.renderWorkspace()
    await settle()
    expect(h.session.unread.get('A')).toMatchObject({
      asOfSeq: moveSeq, main: { position: watermark, unreadCount: 0 },
      entry: { boundary: watermark, unreadAtEntry: 0 },
    })
  } finally { await h.close() }
})

it('supersedes L at 1,000 ms and waits for A11 without a list error or a retry', async () => {
  const h = harness()
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot())
    await h.loading; await settle()
    h.renderWorkspace()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.net.sockets).toHaveLength(1)
    expect(h.readStartup.mock.calls[0][2]?.aborted).toBe(true)
    expect(h.session.channels.get().status).toBe('loading')
    expect(h.session.channels.activityTarget?.failure()).toBeUndefined()
    expect(h.listChannels).not.toHaveBeenCalled()
    const [mark] = performance.getEntriesByName(STARTUP_MARKS.listSuperseded) as PerformanceMark[]
    expect(mark.detail).toEqual({ id: h.readStartup.mock.calls[0][3], reasons: ['superseded'] })
    h.l.resolve(listOnly(['late-list']))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(h.session.channels.get().status).toBe('loading')
    expect(h.listChannels).not.toHaveBeenCalled()
    expect(h.readInitialChannels).not.toHaveBeenCalled()
    h.ready()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.listChannels).toHaveBeenCalledOnce()
    expect(h.session.channels.get().channels.map(row => row.id)).toEqual(['A'])
    expect((performance.getEntriesByName(CHANNEL_READ_MARK).at(-1) as PerformanceMark).detail.reasons).toEqual(['reconcile'])
    expect(h.readInitialChannels).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('uses the Channel-list fallback when L fails without delaying the displayed Timeline', async () => {
  const h = harness()
  const fallback = deferred<Result<ChannelList>>()
  h.readInitialChannels.mockReturnValueOnce(fallback.promise)
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot())
    await h.loading; await settle()
    h.l.resolve(network)
    await settle()
    expect(h.readInitialChannels).toHaveBeenCalledExactlyOnceWith('o', expect.any(AbortSignal), true)
    expect(h.net.sockets).toHaveLength(1)
    const host = h.renderWorkspace()
    await settle()
    expect(queryFirst(host, 'article')?.textContent).toContain(body)
    fallback.resolve(ok(list(['A'])))
    await settle()
    expect(h.session.channels.get().status).toBe('ready')
    expect(h.readStartup.mock.calls[0][2]?.aborted).toBe(false)
  } finally { await h.close() }
})

it.each([false, true])('rereads T once against L before the claim with a generation conflict = %s', async conflict => {
  const h = harness('A')
  const reread = deferred<Result<InitialTimelineResponse>>()
  h.readStartupTimeline.mockReturnValueOnce(h.t.promise).mockReturnValueOnce(reread.promise)
  try {
    h.me.resolve(identity); h.l.resolve(listOnly(['A'], rotated)); h.t.resolve(snapshot())
    await settle()
    expect(h.readStartupTimeline).toHaveBeenCalledOnce()
    h.core.resolve()
    await settle()
    expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
    expect(h.readStartupTimeline.mock.calls[1][1]).toEqual({ channel_id: 'A', history_generation: rotated })
    expect(h.openSession).not.toHaveBeenCalled()
    expect(performance.getEntriesByName(STARTUP_MARKS.timelineReread)).toHaveLength(1)
    reread.resolve(conflict ? denied(409, 'history_generation_changed') : snapshot('A', rotated))
    await h.loading; await settle()
    expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
    if (conflict) {
      expect(h.session.sync.get().historyEpoch).toBeGreaterThan(0)
      expect(h.loadTimeline).toHaveBeenCalled()
    } else {
      expect(h.session.sync.get().historyGeneration).toBe(rotated)
      expect(h.session.sync.get().channels.A.cursor).toBe(7)
      expect(h.loadTimeline).not.toHaveBeenCalled()
    }
  } finally { await h.close() }
})

it.each([false, true])('classifies mismatched L as Stale after claim and lets C8 handle a fresh conflict = %s', async conflict => {
  const h = harness()
  if (conflict) h.listChannels.mockResolvedValueOnce(denied(409, 'history_generation_changed'))
  else h.listChannels.mockResolvedValueOnce(ok(list(['A'], rotated)))
  try {
    const claimed = conflict ? generation : rotated
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot('A', claimed))
    await h.loading; await settle()
    const epoch = h.session.sync.get().historyEpoch
    expect(h.session.sync.get().channels.A.cursor).toBe(7)
    h.l.resolve(listOnly(['stale'], conflict ? rotated : generation))
    await settle()
    expect(h.readStartupTimeline).toHaveBeenCalledOnce()
    expect(h.listChannels).toHaveBeenCalledOnce()
    expect(h.session.channels.get().channels.some(c => c.id === 'stale')).toBe(false)
    if (conflict) {
      expect(h.session.sync.get().historyEpoch).toBeGreaterThan(epoch)
      expect(h.loadTimeline).toHaveBeenCalled()
    } else {
      expect(h.session.sync.get().historyGeneration).toBe(rotated)
      expect(h.session.sync.get().channels.A.cursor).toBe(7)
      expect(h.session.sync.get().historyEpoch).toBe(epoch)
      expect(h.loadTimeline).not.toHaveBeenCalled()
    }
  } finally { await h.close() }
})

it.each([
  { source: 'L', ids: ['B'], switched: false, want: 'B' },
  { source: 'A11', ids: ['B'], switched: false, want: 'B' },
  { source: 'L', ids: [], switched: false, want: null },
  { source: 'L', ids: ['C', 'B'], switched: true, want: 'B' },
])('checks default-Channel drift on the first accepted $source list with $ids and switch = $switched', async ({ source, ids, switched, want }) => {
  const h = harness()
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot())
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()
    expect(queryFirst(host, 'article')?.textContent).toContain(body)
    if (switched) {
      h.navigation.navigate({ type: 'channel', organizationId: 'o', channelId: 'B' })
      await settle()
      expect(h.session.channels.get().selectedId).toBe('B')
    }
    if (source === 'L') h.l.resolve(listOnly(ids))
    else {
      h.listChannels.mockResolvedValueOnce(ok(list(ids)))
      await vi.advanceTimersByTimeAsync(1_000)
      h.ready()
      await vi.advanceTimersByTimeAsync(500)
    }
    await settle()
    expect(h.session.channels.get().selectedId).toBe(want)
    expect(h.session.topics.get('A').lines).toHaveLength(0)
    expect(h.fetch.mock.calls.some(([url]) => String(url).includes('/channels/A'))).toBe(false)
    expect(host.textContent).not.toContain(body)
  } finally { await h.close() }
})

it.each([null, 'A'])('handles a failed T on route %s without waiting for L', async route => {
  const h = harness(route)
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(network)
    await h.loading; await settle()
    expect(h.openSession).toHaveBeenCalledOnce()
    expect(h.session.channels.get().selectedId).toBe(route)
    expect(h.net.sockets).toHaveLength(0)
    expect(h.readInitialTimeline).toHaveBeenCalledTimes(route ? 1 : 0)
    expect(h.loadTimeline).not.toHaveBeenCalled()
    h.l.resolve(listOnly(['A']))
    await settle()
    expect(h.session.channels.get().selectedId).toBe('A')
  } finally { await h.close() }
})

it.each([undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('uses the per-Channel Timeline when T has read_seq=%s', async readSeq => {
  const h = harness('A')
  try {
    const t = snapshot()
    if (!t.ok || !t.data.timeline) throw new Error('Missing Timeline fixture')
    const discardedBody = 'Message from rejected T'
    t.data.timeline.page.items = [{ kind: 'message', message: { ...record(watermark, 'A'), body: discardedBody } }]
    if (readSeq === undefined) Reflect.deleteProperty(t.data.timeline, 'read_seq')
    else t.data.timeline.read_seq = readSeq
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(t)
    await h.loading; await settle()

    expect(h.readInitialTimeline).toHaveBeenCalledExactlyOnceWith('o', 'A', { history_generation: undefined }, undefined, expect.any(AbortSignal))
    expect(h.session.topics.get('A').lines).toMatchObject([{ kind: 'message', message: { body } }])
    h.renderWorkspace()
    await settle()
    expect(h.session.unread.get('A').entry).toMatchObject({ boundary: null })

    h.l.resolve(listOnly(['A']))
    await settle()
    expect(h.session.unread.get('A').entry).toMatchObject({ boundary: watermark, unreadAtEntry: 0 })
    expect(h.renderWorkspace().textContent).toContain(body)
    expect(h.renderWorkspace().textContent).not.toContain(discardedBody)
  } finally { await h.close() }
})

it.each([
  { route: null, deniedRead: '/me', status: 401, error: 'invalid credentials' },
  { route: null, deniedRead: '/me', status: 403, error: 'forbidden' },
  { route: null, deniedRead: '/me', status: 404, error: 'organization_unavailable' },
  { route: null, deniedRead: 'T', status: 401, error: 'invalid credentials' },
  { route: null, deniedRead: 'T', status: 403, error: 'forbidden' },
  { route: null, deniedRead: 'T', status: 404, error: 'organization_unavailable' },
  { route: 'A', deniedRead: '/me', status: 401, error: 'invalid credentials' },
  { route: 'A', deniedRead: '/me', status: 403, error: 'forbidden' },
  { route: 'A', deniedRead: '/me', status: 404, error: 'organization_unavailable' },
  { route: 'A', deniedRead: 'T', status: 401, error: 'invalid credentials' },
  { route: 'A', deniedRead: 'T', status: 403, error: 'forbidden' },
  { route: 'A', deniedRead: 'T', status: 404, error: 'organization_unavailable' },
])('does not open Stage 1 when $deniedRead denies route $route with $status', async ({ route, deniedRead, status, error }) => {
  const h = harness(route)
  try {
    h.core.resolve(); h.l.resolve(listOnly(['A']))
    if (deniedRead === 'T') {
      h.me.resolve(identity)
      await settle()
      expect(h.openSession).not.toHaveBeenCalled()
      h.t.resolve(denied(status, error))
    } else {
      h.t.resolve(snapshot())
      await settle()
      expect(h.openSession).not.toHaveBeenCalled()
      expect(h.renderWorkspace().textContent).not.toContain(body)
      h.me.resolve(denied(status, error))
    }
    await h.loading; await settle()
    expect(h.openSession).not.toHaveBeenCalled()
    expect(h.auth.session).toBeNull()
    expect(h.renderWorkspace().textContent).not.toContain(body)
    expect(h.net.sockets).toHaveLength(0)
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.readInitialChannels).not.toHaveBeenCalled()
    expect(performance.getEntriesByName(STARTUP_MARKS.stage1)).toHaveLength(0)
  } finally { await h.close() }
})

it.each<[number, string]>([
  [401, 'invalid credentials'],
  [403, 'forbidden'],
  [404, 'organization_unavailable'],
])('T %s before /me blocks Stage 1', async (status, error) => {
  const h = harness()
  try {
    h.core.resolve()
    h.l.resolve(listOnly(['A']))
    await settle()
    expect(h.readStartupTimeline).toHaveBeenCalledOnce()
    h.t.resolve(denied(status, error))
    await settle()
    expect(h.openSession).not.toHaveBeenCalled()

    h.me.resolve(identity)
    await h.loading; await settle()
    expect(h.openSession).not.toHaveBeenCalled()
    expect(h.auth.session).toBeNull()
    expect(queryFirst(h.renderWorkspace(), 'article')).toBeNull()
    expect(h.net.sockets).toHaveLength(0)
    expect(performance.getEntriesByName(STARTUP_MARKS.stage1)).toHaveLength(0)
  } finally { await h.close() }
})

it.each([
  'foreign Channel', 'unknown Channel', 'private non-member', 'revoked private grant',
  'stale private grant after reactivation', 'ungranted Guest', 'DM non-participant', 'lapsed DM grant',
])('keeps a scoped denial private for %s and accepts the authorized default', async () => {
  const explicit = harness('A')
  try {
    explicit.me.resolve(identity); explicit.core.resolve(); explicit.l.resolve(listOnly(['B']))
    explicit.t.resolve(denied(404, 'channel not found'))
    await explicit.loading; await settle()
    expect(explicit.openSession).toHaveBeenCalledOnce()
    expect(explicit.session.sync.get().channels.A.state).toBe('unavailable')
    expect(explicit.renderWorkspace().textContent).toContain('このチャンネルは利用できません')
    expect(explicit.renderWorkspace().textContent).not.toContain(body)
    expect(explicit.readInitialTimeline).not.toHaveBeenCalled()
    expect(explicit.loadTimeline).not.toHaveBeenCalled()
  } finally { await explicit.close() }

  const fallback = harness()
  try {
    fallback.me.resolve(identity); fallback.core.resolve(); fallback.l.resolve(listOnly(['B'])); fallback.t.resolve(snapshot('B'))
    await fallback.loading; await settle()
    expect(fallback.session.channels.get().selectedId).toBe('B')
    expect(fallback.session.sync.get().channels.A).toBeUndefined()
  } finally { await fallback.close() }
})

it('recovers a default Timeline reread conflict through C8 before choosing a Channel from a fresh list', async () => {
  const h = harness()
  h.readStartupTimeline.mockReturnValueOnce(h.t.promise).mockResolvedValueOnce(denied(409, 'history_generation_changed'))
  const fresh = deferred<Result<ChannelList>>()
  h.listChannels.mockReturnValueOnce(fresh.promise)
  try {
    h.me.resolve(identity); h.l.resolve(listOnly(['stale'], rotated)); h.t.resolve(snapshot())
    await settle()
    h.core.resolve()
    await h.loading; await settle()
    expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
    expect(h.session.sync.get().historyEpoch).toBeGreaterThan(0)
    expect(h.session.channels.get().selectedId).toBeNull()
    h.ready()
    await vi.advanceTimersByTimeAsync(500)
    expect(h.listChannels).toHaveBeenCalledOnce()
    fresh.resolve(ok(list(['B'])))
    await settle()
    expect(h.session.channels.get().selectedId).toBe('B')
  } finally { await h.close() }
})

it('fences a pending L and deferred socket on sign-out', async () => {
  const h = harness()
  try {
    h.me.resolve(identity); h.core.resolve(); h.t.resolve(snapshot())
    await h.loading; await settle()
    expect(h.session.channels.get().selectedId).toBe('A')
    expect(h.net.sockets).toHaveLength(0)
    await h.auth.signOut()
    expect(h.readStartup.mock.calls[0][2]?.aborted).toBe(true)
    h.l.resolve(listOnly(['B']))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.auth.session).toBeNull()
    expect(h.net.sockets).toHaveLength(0)
    expect(h.listChannels).not.toHaveBeenCalled()
    expect(h.readInitialChannels).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it.each([
  { pending: 'T', status: 200 },
  { pending: 'T', status: 401 },
  { pending: 'L', status: 200 },
  { pending: 'L', status: 401 },
])('fences $pending on switch (late $status)', async ({ pending, status }) => {
  const schedule = vi.spyOn(globalThis, 'setTimeout')
  const cancel = vi.spyOn(globalThis, 'clearTimeout')
  const h = harness()
  try {
    h.me.resolve(identity); h.core.resolve()
    if (pending === 'L') {
      h.t.resolve(snapshot())
      await h.loading
    }
    await settle()
    const oldSession = h.auth.session
    expect(Boolean(oldSession)).toBe(pending === 'L')
    expect(h.net.sockets).toHaveLength(0)
    const gateTimers = schedule.mock.calls.flatMap(([, delay], index) =>
      delay === 1_000 ? [schedule.mock.results[index].value] : [])
    expect(gateTimers).toHaveLength(pending === 'L' ? 1 : 0)

    const nextMe = deferred<Result<Identity>>()
    h.getOrganization.mockReturnValueOnce(nextMe.promise)
    h.readStartup.mockResolvedValueOnce(listOnly(['B']))
    h.readStartupTimeline.mockResolvedValueOnce(snapshot('B'))
    const switching = h.auth.selectOrganization(nextOrganization.organization_id)
    await h.loading; await settle()
    expect(h.auth.session).toBeNull()
    for (const timer of gateTimers) expect(cancel).toHaveBeenCalledWith(timer)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.net.sockets).toHaveLength(0)
    expect(performance.getEntriesByName(STARTUP_MARKS.listSuperseded)).toHaveLength(0)

    nextMe.resolve(ok({ member, organization: nextOrganization }))
    await switching; await settle()
    const nextSession = h.auth.session
    const nextChannels = h.session.channels
    expect(h.auth.selectedOrganizationId).toBe(nextOrganization.organization_id)
    expect(h.auth.organizationStatus).toBe('ready')
    expect(nextChannels.get().channels.map(row => row.id)).toEqual(['B'])
    expect(h.net.sockets).toHaveLength(1)
    const opened = h.openSession.mock.calls.map(([, , org]) => org)
    expect(opened).toEqual(pending === 'L' ? ['o', nextOrganization.organization_id] : [nextOrganization.organization_id])

    const ended = denied(401, 'invalid credentials')
    if (pending === 'T') h.t.resolve(status === 401 ? ended : snapshot('A'))
    else h.l.resolve(status === 401 ? ended : listOnly(['old-list']))
    await settle()
    expect(h.openSession).toHaveBeenCalledTimes(opened.length)
    expect(h.net.sockets).toHaveLength(1)
    expect(performance.getEntriesByName(STARTUP_MARKS.listSuperseded)).toHaveLength(0)
    if (status === 401) {
      expect(h.auth.view).toEqual({ screen: 'signin', notice: sessionEndedMessage })
      expect(h.auth.session).toBeNull()
      expect(h.net.socket.closed).toBe(true)
    } else {
      expect(h.auth.session).toBe(nextSession)
      expect(nextChannels.get().channels.map(row => row.id)).toEqual(['B'])
      expect(h.session.sync.get().channels.A).toBeUndefined()
      if (oldSession) expect(oldSession.channels.state.channels).toEqual([])
    }
  } finally {
    schedule.mockRestore()
    cancel.mockRestore()
    await h.close()
  }
})

it('drops T when the Channel route changes before the claim', async () => {
  const h = harness('A')
  try {
    h.me.resolve(identity)
    await settle()
    h.navigation.navigate({ type: 'channel', organizationId: 'o', channelId: 'B' })
    h.t.resolve(snapshot('A'))
    h.core.resolve()
    await h.loading; await settle()
    expect(h.session.channels.get().selectedId).toBe('B')
    expect(h.session.sync.get().channels.A).toBeUndefined()
    expect(h.session.topics.get('A').lines).toHaveLength(0)
    expect(h.readInitialTimeline).toHaveBeenCalledExactlyOnceWith('o', 'B', { history_generation: undefined }, undefined, expect.any(AbortSignal))
  } finally { await h.close() }
})
