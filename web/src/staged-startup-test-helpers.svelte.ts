import { flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, vi } from 'vitest'
import { channel, fakeNetwork, ok, record } from './adapter-test-helpers.svelte'
import type { ChannelList, DmChanges, Identity, InitialTimelineResponse, Result } from './api'
import type { StartupResponse } from './api-schema'
import { createAuth, type AuthDeps } from './auth.svelte'
import { CHANNEL_READ_MARK, STARTUP_MARKS } from './channels'
import { channelsAdapter } from './channels.svelte'
import { dmsAdapter } from './dms.svelte'
import { createNavigation, type NavigationBrowser } from './navigation'
import { createSession } from './session'
import { installMiniDom } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import { deferred } from './topic-test-helpers'
import { topicsAdapter } from './topics.svelte'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom({ observers: true, initialScrollHeight: 600, initialClientHeight: 300 })
export const generation = record(1, 'A').history_generation
export const rotated = '00000000-0000-4000-8000-000000001367'
export const body = 'Message from the initial Timeline'
export const watermark = 7
const organization: Identity['organization'] = { organization_id: 'o', name: 'Acme', capabilities: {
  can_create_channels: { allowed: false }, can_invite: { allowed: false },
  can_manage_roles: { allowed: false }, can_deactivate_members: { allowed: false },
} }
export const nextOrganization = { ...organization, organization_id: 'other', name: 'Other Organization' }
export const member: Identity['member'] = { id: 'me', role: 'member', name: 'Reader' }
export const identity = ok<Identity>({ member, organization })
export const network = { ok: false, kind: 'network' } as const
export const denied = (status: number, error: string) => ({ ok: false, kind: 'http', status, error } as const)
export const list = (ids: string[], gen = generation, readSeq = watermark): ChannelList => ({
  history_generation: gen,
  channels: ids.map(id => ({
    ...channel(id, `Channel ${id}`), history_generation: gen, as_of_seq: watermark, read_seq: readSeq,
    unread_count: Number(readSeq < watermark), main_unread_count: Number(readSeq < watermark), mention_unread_count: 0, main_mention_unread_count: 0,
  })),
})
export const listOnly = (ids: string[], gen = generation, readSeq = watermark) => ok<StartupResponse>({ channel_list: list(ids, gen, readSeq), timeline: null })
export const snapshot = (id = 'A', gen = generation, readSeq = watermark) => ok<InitialTimelineResponse>({
  timeline: {
    channel_id: id, channel: { name: `Channel ${id}`, kind: 'channel', archived: false },
    read_seq: readSeq,
    page: { history_generation: gen, as_of_seq: watermark, observed_seq: watermark, has_more: false, items: [{
      kind: 'message', message: { ...record(watermark, id), history_generation: gen, body },
    }] },
    authors: { identities: [] },
  },
})

export function harness(route: string | null = null) {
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
  const listChannels = vi.fn<NonNullable<typeof options.unreadApi>['listChannels']>(async () => ok(list(['A'])))
  const loadTimeline = vi.fn(options.topicsApi!.listTimeline)
  let raw: ReturnType<typeof createSession> | undefined
  const signIn = vi.fn<AuthDeps['signIn']>()
  const seedTimelineAuthors = vi.fn()
  const openSession = vi.fn<AuthDeps['openSession']>((selfId, onEnded, organizationId, _drafts, _onIdentity,
    initialRole, accountSignal, _initialCanCreateChannels, initialChannels, initialSelection) => {
    raw = createSession({
      ...options, selfId, onEnded, organizationId, initialRole, accountSignal, initialChannels, ...initialSelection,
      sync: { ...options.sync, random: () => 0.5 }, channelsApi: undefined,
      topicsApi: { ...options.topicsApi!, listTimeline: loadTimeline },
      onTimelineAuthors: identities => { seedTimelineAuthors(identities); initialSelection?.onTimelineAuthors?.(identities) },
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
    signIn, signOut: async () => true, setupAndSignIn: vi.fn(),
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
    getOrganization, coreReady, openSession, listChannels, loadTimeline, navigation, renderWorkspace, dmChanges, signIn, seedTimelineAuthors,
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

