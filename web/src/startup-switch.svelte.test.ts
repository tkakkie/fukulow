import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAuth, type AuthDeps } from './auth.svelte'
import { sessionEndedMessage } from './auth'
import type { ChannelList, DisplayIdentity, Identity, Result, Role, InitialTimelineSnapshot, TimelinePage } from './api'
import { channelsAdapter } from './channels.svelte'
import { createMembers } from './members'
import { membersAdapter } from './members.svelte'
import { createSession, type SessionOptions } from './session'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import { channel, fakeNetwork, ok, record, settle, type FakeNetwork } from './adapter-test-helpers.svelte'
import { createNavigation, type NavigationBrowser } from './navigation'
import { deferred } from './topic-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const fullCapabilities = {
  can_invite: { allowed: true },
  can_create_channels: { allowed: true },
  can_deactivate_members: { allowed: true },
  can_manage_roles: { allowed: true },
} as const

const guestCapabilities = {
  can_invite: { allowed: false },
  can_create_channels: { allowed: false },
  can_deactivate_members: { allowed: false },
  can_manage_roles: { allowed: false },
} as const

const generation = '00000000-0000-4000-8000-000000000515'

const orgSummary = (id: string, role: Role = 'owner') => ({
  organization_id: id,
  name: `Org ${id}`,
  capabilities: role === 'guest' ? guestCapabilities : fullCapabilities,
})

const orgIdentity = (orgId: string, memberId = 'owner', role: Role = 'owner'): Identity => ({
  member: { id: memberId, name: memberId, role },
  organization: orgSummary(orgId, role),
})

const accountIdentity = (id: string, orgs = ['org-a', 'org-b', 'org-c']) => ({
  account: { id, email: `${id}@example.com` },
  organizations: orgs.map(orgId => orgSummary(orgId)),
})

const channelList = (ids: string[], gen = generation): ChannelList => ({
  history_generation: gen,
  channels: ids.map(id => ({
    ...channel(id),
    history_generation: gen,
    as_of_seq: 0,
    read_seq: 0,
    unread_count: 0,
    main_unread_count: 0,
    mention_unread_count: 0,
    main_mention_unread_count: 0,
  })),
})

const projection = (channelId: string, seq: number, gen = generation): InitialTimelineSnapshot['page'] => ({
  history_generation: gen,
  as_of_seq: seq,
  observed_seq: seq,
  has_more: false,
  items: seq > 0 ? [{ kind: 'message', message: record(seq, channelId) }] : [],
})

const timelinePage = (channelId: string, seq: number): TimelinePage => ({
  ...projection(channelId, seq),
  authors: { identities: [] },
})

type StartupFixture = { channel_list: ChannelList; timeline: InitialTimelineSnapshot }

const startupOk = (
  channels: string[],
  timelineChannel: string,
  seq: number,
  identities: DisplayIdentity[] = [],
  gen = generation,
): Result<StartupFixture> => ok({
  channel_list: channelList(channels, gen),
  timeline: {
    channel_id: timelineChannel,
    channel: { name: timelineChannel, kind: 'channel', archived: false },
    read_seq: 0,
    page: projection(timelineChannel, seq, gen),
    authors: { identities },
  },
})

function testNavigation(orgId: string, channelId: string | null = null) {
  const hrefFor = (org: string, ch: string | null) =>
    ch ? `https://fukulow.invalid/o/${org}/c/${ch}` : `https://fukulow.invalid/o/${org}`
  const location = { href: hrefFor(orgId, channelId) }
  const browser = Object.assign(new EventTarget(), { location, history: {} })
  return {
    navigation: createNavigation(browser as unknown as NavigationBrowser),
    go(org: string, ch: string | null = null) {
      location.href = hrefFor(org, ch)
      browser.dispatchEvent(new Event('popstate'))
    },
  }
}

function stack({
  readStartup = vi.fn(async (orgId: string, ch: string | null) =>
    startupOk([ch ?? `${orgId}-ch`], ch ?? `${orgId}-ch`, 1)),
  ...over
}: Omit<Partial<AuthDeps>, 'readStartup'> & {
  readStartup?: (orgId: string, channelId: string | null, fetch?: typeof globalThis.fetch, signal?: AbortSignal) => Promise<Result<StartupFixture>>
} = {}, navigation?: Parameters<typeof createAuth>[1], sessionOptions?: Partial<SessionOptions>) {
  const nets: FakeNetwork[] = []
  const sessions: ReturnType<typeof createSession>[] = []
  const seededAuthors: Array<{ organizationId: string; identities: DisplayIdentity[] }> = []
  const memberLoads = vi.fn(async () => ok({ members: [] }))
  const pendingLists = new Map<string, (result: Result<StartupFixture>) => void>()
  const auth = createAuth({
    restore: vi.fn(async () => ({ screen: 'app' as const, identity: accountIdentity('owner') })),
    signIn: vi.fn(async (email: string) => ok({ identity: accountIdentity(email.split('@')[0]), expires_in: 60, session_tag: 'signed-in' })),
    setupAndSignIn: vi.fn(),
    signOut: vi.fn(async () => true),
    getOrganization: vi.fn(async (id: string) => ok(orgIdentity(id))),
    readStartup: id => new Promise<Result<StartupFixture>>(resolve => { pendingLists.set(id, resolve) })
      .then(result => result.ok ? ok({ channel_list: result.data.channel_list, timeline: null }) : result),
    readStartupTimeline(id, query, fetch, signal) {
      const resolveList = pendingLists.get(id)
      pendingLists.delete(id)
      return readStartup(id, query.channel_id ?? null, fetch, signal).then(result => {
        resolveList?.(result)
        return result.ok ? ok({ timeline: result.data.timeline }) : result
      })
    },
    readInitialChannels: vi.fn(async (orgId: string) => ok(channelList([`${orgId}-fallback`]))),
    readInitialTimeline: vi.fn(async (_orgId: string, ch: string) => ok(timelinePage(ch, 1))),
    openMembers: (id, onEnded, onUnavailable, access) => {
      const controller = createMembers(id, onEnded, onUnavailable, {
        listMembers: memberLoads,
        changeRole: vi.fn(),
        deactivateMember: vi.fn(),
        createInvite: vi.fn(),
        baseUrl: () => 'https://fukulow.invalid',
      }, access)
      const seed = controller.authors.seed.bind(controller.authors)
      controller.authors.seed = identities => { seededAuthors.push({ organizationId: id, identities }); seed(identities) }
      return membersAdapter(controller)
    },
    openSession(selfId, onEnded, organizationId, _drafts, _onIdentity, initialRole, accountSignal, initialCanCreateChannels, initialChannels, initialSelection) {
      const net = fakeNetwork()
      nets.push(net)
      const options = net.options(selfId)
      const session = createSession({
        selfId, onEnded, organizationId, initialRole, initialCanCreateChannels, initialChannels, accountSignal,
        ...options, ...sessionOptions, ...initialSelection,
        sync: { ...options.sync, ...sessionOptions?.sync },
      })
      sessions.push(session)
      if (initialSelection?.connectGate) {
        void initialSelection.connectGate.then(() => { if (net.socket) net.socket.onReady() })
      } else net.socket.onReady()
      return {
        channels: channelsAdapter(session.channels, session.channelCreation),
        sync: syncAdapter(session.sync),
        topics: id => topicsAdapter(session.topics, id),
        memberListAccess: session.memberListAccess,
        holdActivity: session.holdActivity,
        close: session.close,
      }
    },
    ...over,
  }, navigation)
  return { auth, nets, sessions, seededAuthors, memberLoads }
}

it('explicit Organization switch starts /startup in parallel with Organization read and uses its channels, timeline and authors', async () => {
  const orgBRead = deferred<Result<Identity>>()
  const orgBStartup = deferred<Result<StartupFixture>>()
  const getOrganization = vi.fn((id: string) =>
    id === 'org-b' ? orgBRead.promise : Promise.resolve(ok(orgIdentity(id))))
  const readStartup = vi.fn((id: string) =>
    id === 'org-b' ? orgBStartup.promise : Promise.resolve(startupOk(['a1'], 'a1', 1)))
  const readInitialChannels = vi.fn(async () => ok(channelList(['fallback'])))
  const readInitialTimeline = vi.fn(async (_org: string, ch: string) => ok(timelinePage(ch, 99)))
  const authors: DisplayIdentity[] = [{ id: 'author-b', name: 'Author B', deactivated: false }]
  const s = stack({ getOrganization, readStartup, readInitialChannels, readInitialTimeline })
  try {
    await s.auth.load()
    await settle()
    s.seededAuthors.length = 0
    expect(s.auth.selectedOrganizationId).toBe('org-a')
    expect(readStartup).toHaveBeenCalledTimes(1)

    const switching = s.auth.selectOrganization('org-b')
    await settle()
    // Both /me and /startup are in flight together before /me resolves.
    expect(getOrganization).toHaveBeenCalledWith('org-b')
    expect(readStartup).toHaveBeenCalledTimes(2)
    expect(readStartup).toHaveBeenLastCalledWith('org-b', null, undefined, expect.any(AbortSignal))

    // /startup resolves before /me: nothing may be shown or cached until Membership is confirmed.
    orgBStartup.resolve(startupOk(['b1'], 'b1', 7, authors))
    await settle()
    expect(s.auth.organizationStatus).toBe('loading')
    expect(s.auth.organization).toBeNull()
    expect(s.auth.session).toBeNull()
    expect(s.auth.members).toBeNull()
    expect(s.sessions).toHaveLength(1)
    expect(s.seededAuthors).toEqual([])

    // Confirming Membership publishes the startup channels, timeline and authors without extra reads.
    orgBRead.resolve(ok(orgIdentity('org-b')))
    await switching
    await settle()
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.auth.organization?.organization.organization_id).toBe('org-b')
    expect(s.sessions).toHaveLength(2)
    expect(s.sessions[1].channels.get().channels.map(c => c.id)).toEqual(['b1'])
    expect(s.sessions[1].topics.get('b1').lines).toMatchObject([{ kind: 'message', message: { id: 'id7' } }])
    expect(s.nets[1].socket.sent).toContainEqual({ type: 'subscribe', channel_id: 'b1', after_seq: 7, history_generation: generation })
    expect(s.nets[1].history).toEqual([])
    expect(s.seededAuthors).toEqual([{ organizationId: 'org-b', identities: authors }])
    expect(readInitialChannels).not.toHaveBeenCalled()
    expect(readInitialTimeline).not.toHaveBeenCalled()
  } finally {
    await s.auth.signOut()
  }
})

it.each([
  ['organization_unavailable', { ok: false as const, kind: 'http' as const, status: 404, error: 'organization_unavailable' }],
  ['session_ended', { ok: false as const, kind: 'http' as const, status: 401 }],
  ['transient_error', { ok: false as const, kind: 'http' as const, status: 503, error: 'unavailable' }],
])('publishes nothing from /startup when Organization read reports %s', async (outcome, orgFailure) => {
  const orgBRead = deferred<Result<Identity>>()
  const orgBStartup = deferred<Result<StartupFixture>>()
  const readInitialChannels = vi.fn(async () => ok(channelList(['fallback'])))
  const readInitialTimeline = vi.fn(async (_org: string, ch: string) => ok(timelinePage(ch, 1)))
  const s = stack({
    getOrganization: vi.fn((id: string) => id === 'org-b' ? orgBRead.promise : Promise.resolve(ok(orgIdentity(id)))),
    readStartup: vi.fn((id: string) => id === 'org-b' ? orgBStartup.promise : Promise.resolve(startupOk(['a1'], 'a1', 1))),
    readInitialChannels,
    readInitialTimeline,
  })
  try {
    await s.auth.load()
    await settle()
    s.seededAuthors.length = 0

    const switching = s.auth.selectOrganization('org-b')
    await settle()
    orgBStartup.resolve(startupOk(['b-secret'], 'b-secret', 5, [{ id: 'u1', name: 'Secret', deactivated: false }]))
    await settle()
    expect(s.auth.session).toBeNull()
    expect(s.seededAuthors).toEqual([])

    orgBRead.resolve(orgFailure)
    await switching
    await settle()
    expect(s.sessions).toHaveLength(1)
    expect(s.auth.session).toBeNull()
    expect(s.auth.organization).toBeNull()
    expect(s.seededAuthors).toEqual([])
    expect(readInitialChannels).not.toHaveBeenCalled()
    expect(readInitialTimeline).not.toHaveBeenCalled()
    if (outcome === 'session_ended') {
      expect(s.auth.view).toEqual({ screen: 'signin', notice: sessionEndedMessage })
    } else if (outcome === 'organization_unavailable') {
      expect(s.auth.view.screen).toBe('app')
      expect(s.auth.organizationStatus).toBe('unavailable')
    } else {
      expect(s.auth.view.screen).toBe('app')
      expect(s.auth.organizationStatus).toBe('error')
    }
  } finally {
    if (s.auth.view.screen === 'app') await s.auth.signOut()
  }
})

it('fences a switch replaced by another switch and separates Account 401 from Organization invalidation', async () => {
  const orgBRead = deferred<Result<Identity>>()
  const orgBStartup = deferred<Result<StartupFixture>>()
  const orgB2Read = deferred<Result<Identity>>()
  const orgB2Startup = deferred<Result<StartupFixture>>()
  let bCalls = 0
  const s = stack({
    getOrganization: vi.fn((id: string) => {
      if (id === 'org-b') return bCalls === 1 ? orgBRead.promise : orgB2Read.promise
      return Promise.resolve(ok(orgIdentity(id)))
    }),
    readStartup: vi.fn((id: string) => {
      if (id === 'org-b') return bCalls === 1 ? orgBStartup.promise : orgB2Startup.promise
      return Promise.resolve(startupOk([`${id}-ch`], `${id}-ch`, 3, [{ id: `${id}-author`, name: id, deactivated: false }]))
    }),
  })
  try {
    await s.auth.load()
    await settle()

    // Switch to org-b, then immediately replace with org-c before org-b settles.
    bCalls = 1
    const firstSwitch = s.auth.selectOrganization('org-b')
    await settle()
    await s.auth.selectOrganization('org-c')
    await settle()
    expect(s.auth.selectedOrganizationId).toBe('org-c')
    expect(s.auth.organizationStatus).toBe('ready')

    // Late org-b unavailable and org-b /me success must not affect org-c.
    orgBStartup.resolve({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
    orgBRead.resolve(ok(orgIdentity('org-b')))
    await firstSwitch
    await settle()
    expect(s.auth.selectedOrganizationId).toBe('org-c')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.auth.session?.channels.state.channels.map(c => c.id)).toEqual(['org-c-ch'])
    expect(s.auth.view.screen).toBe('app')

    // Now start another switch to org-b, replace with org-c, and deliver a same-Account 401 from org-b /startup.
    bCalls = 2
    const secondSwitch = s.auth.selectOrganization('org-b')
    await settle()
    await s.auth.selectOrganization('org-c')
    await settle()
    orgB2Startup.resolve({ ok: false, kind: 'http', status: 401 })
    orgB2Read.resolve(ok(orgIdentity('org-b')))
    await secondSwitch
    await settle()
    expect(s.auth.view).toEqual({ screen: 'signin', notice: sessionEndedMessage })
  } finally {
    if (s.auth.view.screen === 'app') await s.auth.signOut()
  }
})

it('aborts and fences late /startup responses after sign-out and Account replacement', async () => {
  for (const lateResult of [
    startupOk(['stale'], 'stale', 9, [{ id: 'stale-a', name: 'Stale', deactivated: false }]),
    { ok: false as const, kind: 'http' as const, status: 404, error: 'organization_unavailable' },
    { ok: false as const, kind: 'http' as const, status: 401 },
  ]) {
    const orgBRead = deferred<Result<Identity>>()
    const orgBStartup = deferred<Result<StartupFixture>>()
    let capturedSignal: AbortSignal | undefined
    const s = stack({
      getOrganization: vi.fn((id: string) => id === 'org-b' ? orgBRead.promise : Promise.resolve(ok(orgIdentity(id)))),
      readStartup: vi.fn((id: string, _ch: string | null, _f?: typeof fetch, signal?: AbortSignal) => {
        if (id === 'org-b') { capturedSignal = signal; return orgBStartup.promise }
        return Promise.resolve(startupOk([`${id}-ch`], `${id}-ch`, 2))
      }),
    })
    await s.auth.load()
    await settle()

    const switching = s.auth.selectOrganization('org-b')
    await settle()
    expect(capturedSignal?.aborted).toBe(false)

    expect(await s.auth.signOut()).toBe(true)
    expect(capturedSignal?.aborted).toBe(true)
    expect(s.auth.view.screen).toBe('signin')

    // Sign in as a replacement Account and select org-c.
    expect(await s.auth.submitSignIn('next@example.com', 'pw')).toBe(true)
    await settle()
    await s.auth.selectOrganization('org-c')
    await settle()
    const sessionsBefore = s.sessions.length

    // Late transport resolutions from the signed-out Account must be completely fenced.
    orgBStartup.resolve(lateResult)
    orgBRead.resolve({ ok: false, kind: 'http', status: 401 })
    await switching
    await settle()
    expect(s.auth.view.screen).toBe('app')
    expect(s.auth.selectedOrganizationId).toBe('org-c')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.sessions).toHaveLength(sessionsBefore)
    expect(s.auth.session?.channels.state.channels.map(c => c.id)).toEqual(['org-c-ch'])
    await s.auth.signOut()
  }
})

it('denial: an Organization the Account left shows no startup data while another Organization stays selectable', async () => {
  for (const order of ['me-unavailable-first', 'startup-unavailable-first'] as const) {
    const orgLeftRead = deferred<Result<Identity>>()
    const orgLeftStartup = deferred<Result<StartupFixture>>()
    const readInitialChannels = vi.fn(async () => ok(channelList(['fallback'])))
    const readInitialTimeline = vi.fn(async (_org: string, ch: string) => ok(timelinePage(ch, 1)))
    const s = stack({
      getOrganization: vi.fn((id: string) => id === 'org-left' ? orgLeftRead.promise : Promise.resolve(ok(orgIdentity(id)))),
      readStartup: vi.fn((id: string) =>
        id === 'org-left' ? orgLeftStartup.promise : Promise.resolve(startupOk([`${id}-ch`], `${id}-ch`, 4))),
      readInitialChannels,
      readInitialTimeline,
    })
    try {
      await s.auth.load()
      await settle()
      s.seededAuthors.length = 0

      const switching = s.auth.selectOrganization('org-left')
      await settle()
      if (order === 'me-unavailable-first') {
        orgLeftRead.resolve({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
        await settle()
        orgLeftStartup.resolve(startupOk(['left-ch'], 'left-ch', 8, [{ id: 'x', name: 'X', deactivated: false }]))
      } else {
        orgLeftStartup.resolve({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
        await settle()
        orgLeftRead.resolve(ok(orgIdentity('org-left')))
      }
      await switching
      await settle()

      expect(s.auth.organizationStatus).toBe('unavailable')
      expect(s.auth.organization).toBeNull()
      expect(s.auth.session).toBeNull()
      expect(s.sessions).toHaveLength(1)
      expect(s.seededAuthors).toEqual([])
      expect(readInitialChannels).not.toHaveBeenCalled()
      expect(readInitialTimeline).not.toHaveBeenCalled()

      // Positive control: switching to an active Organization still works via /startup.
      await s.auth.selectOrganization('org-c')
      await settle()
      expect(s.auth.organizationStatus).toBe('ready')
      expect(s.auth.session?.channels.state.channels.map(c => c.id)).toEqual(['org-c-ch'])
      expect(s.sessions.at(-1)?.topics.get('org-c-ch').lines).toMatchObject([{ kind: 'message', message: { id: 'id4' } }])
    } finally {
      await s.auth.signOut()
    }
  }
})

it('startup-first C10 settles with stalled /me and keeps late 401', async () => {
  const orgLeftRead = deferred<Result<Identity>>()
  const orgLeftStartup = deferred<Result<StartupFixture>>()
  const readInitialChannels = vi.fn(async () => ok(channelList(['fallback'])))
  const readInitialTimeline = vi.fn(async (_org: string, ch: string) => ok(timelinePage(ch, 1)))
  const s = stack({
    getOrganization: vi.fn((id: string) => id === 'org-left' ? orgLeftRead.promise : Promise.resolve(ok(orgIdentity(id)))),
    readStartup: vi.fn((id: string) =>
      id === 'org-left' ? orgLeftStartup.promise : Promise.resolve(startupOk([`${id}-ch`], `${id}-ch`, 4))),
    readInitialChannels,
    readInitialTimeline,
  })
  try {
    await s.auth.load()
    await settle()
    s.seededAuthors.length = 0

    let settled = false
    const switching = s.auth.selectOrganization('org-left').then(() => { settled = true })
    await settle()
    expect(settled).toBe(false)

    // /startup reports C10 while /me remains stalled: selectOrganization must settle immediately.
    orgLeftStartup.resolve({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
    await switching
    await settle()
    expect(settled).toBe(true)
    expect(s.auth.organizationStatus).toBe('unavailable')
    expect(s.auth.organization).toBeNull()
    expect(s.auth.session).toBeNull()
    expect(s.sessions).toHaveLength(1)
    expect(s.seededAuthors).toEqual([])
    expect(readInitialChannels).not.toHaveBeenCalled()
    expect(readInitialTimeline).not.toHaveBeenCalled()

    // Another Organization stays selectable while the stalled /me is still pending.
    await s.auth.selectOrganization('org-c')
    await settle()
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.auth.selectedOrganizationId).toBe('org-c')

    // A late same-Session 401 from the stalled /me must still sign out the Account Session.
    orgLeftRead.resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view).toEqual({ screen: 'signin', notice: sessionEndedMessage })
  } finally {
    if (s.auth.view.screen === 'app') await s.auth.signOut()
  }
})

it('denial: a private Channel in the route that the Member cannot read stays C9 unavailable with an authorized control', async () => {
  for (const authorized of [false, true]) {
    const { navigation, go } = testNavigation('org-a', 'a1')
    const readStartup = vi.fn(async (orgId: string, ch: string | null): Promise<Result<StartupFixture>> => {
      if (orgId === 'org-b' && ch === 'private-ch') {
        return authorized
          ? startupOk(['public-ch', 'private-ch'], 'private-ch', 6, [{ id: 'p-author', name: 'Private Author', deactivated: false }])
          : { ok: false, kind: 'http', status: 404, error: 'channel not found' }
      }
      return startupOk(['a1'], 'a1', 1)
    })
    const readInitialChannels = vi.fn(async () => ok(channelList(['public-ch'])))
    const readInitialTimeline = vi.fn(async (_org: string, ch: string) => ok(timelinePage(ch, 99)))
    const s = stack({ readStartup, readInitialChannels, readInitialTimeline }, navigation)
    try {
      await s.auth.load()
      await settle()
      s.seededAuthors.length = 0

      go('org-b', 'private-ch')
      await s.auth.selectOrganization('org-b')
      await settle()

      const session = s.sessions.at(-1)!
      const net = s.nets.at(-1)!
      expect(readStartup).toHaveBeenLastCalledWith('org-b', 'private-ch', undefined, expect.any(AbortSignal))
      if (!authorized) {
        expect(readInitialChannels).toHaveBeenCalledOnce()
        expect(readInitialTimeline).not.toHaveBeenCalled()
        expect(session.channels.get().channels.map(c => c.id)).toEqual(['public-ch'])
        expect(session.sync.get().channels['private-ch'].state).toBe('unavailable')
        expect(session.topics.get('private-ch').lines).toEqual([])
        expect(net.socket.sent.filter(f => f.type === 'subscribe' && f.channel_id === 'private-ch')).toHaveLength(0)
        expect(s.seededAuthors).toEqual([])
      } else {
        expect(readInitialChannels).not.toHaveBeenCalled()
        expect(readInitialTimeline).not.toHaveBeenCalled()
        expect(session.sync.get().channels['private-ch'].cursor).toBe(6)
        expect(session.topics.get('private-ch').lines).toMatchObject([{ kind: 'message', message: { id: 'id6' } }])
        expect(net.socket.sent).toContainEqual({ type: 'subscribe', channel_id: 'private-ch', after_seq: 6, history_generation: generation })
        expect(s.seededAuthors).toEqual([{ organizationId: 'org-b', identities: [{ id: 'p-author', name: 'Private Author', deactivated: false }] }])
      }
    } finally {
      navigation.destroy()
      await s.auth.signOut()
    }
  }
})

it('denial: Guest bounds keep ungranted Channels unavailable and directory deferred on explicit switch', async () => {
  for (const granted of [false, true]) {
    const { navigation, go } = testNavigation('org-a', 'a1')
    const targetChannel = granted ? 'granted-ch' : 'ungranted-public'
    const readStartup = vi.fn(async (orgId: string, ch: string | null): Promise<Result<StartupFixture>> => {
      if (orgId === 'org-guest') {
        return granted
          ? startupOk(['granted-ch'], 'granted-ch', 3, [{ id: 'peer', name: 'Peer', deactivated: false }])
          : { ok: false, kind: 'http', status: 404, error: 'channel not found' }
      }
      return startupOk(['a1'], 'a1', 1)
    })
    const readInitialChannels = vi.fn(async () => ok(channelList(['granted-ch'])))
    const readInitialTimeline = vi.fn(async (_org: string, ch: string) => ok(timelinePage(ch, 99)))
    const s = stack({
      getOrganization: vi.fn(async (id: string) =>
        ok(orgIdentity(id, 'guest-1', id === 'org-guest' ? 'guest' : 'owner'))),
      readStartup,
      readInitialChannels,
      readInitialTimeline,
    }, navigation)
    try {
      await s.auth.load()
      await settle()

      go('org-guest', targetChannel)
      await s.auth.selectOrganization('org-guest')
      await settle()

      const session = s.sessions.at(-1)!
      const net = s.nets.at(-1)!
      expect(s.auth.organization?.member.role).toBe('guest')
      expect(s.auth.organization?.organization.capabilities.can_create_channels.allowed).toBe(false)
      expect(s.memberLoads).not.toHaveBeenCalled()
      if (!granted) {
        expect(session.channels.get().channels.map(c => c.id)).toEqual(['granted-ch'])
        expect(session.sync.get().channels['ungranted-public'].state).toBe('unavailable')
        expect(session.topics.get('ungranted-public').lines).toEqual([])
        expect(net.socket.sent.filter(f => f.type === 'subscribe' && f.channel_id === 'ungranted-public')).toHaveLength(0)
        expect(readInitialTimeline).not.toHaveBeenCalled()
      } else {
        expect(session.channels.get().channels.map(c => c.id)).toEqual(['granted-ch'])
        expect(session.sync.get().channels['granted-ch'].cursor).toBe(3)
        expect(session.topics.get('granted-ch').lines).toMatchObject([{ kind: 'message', message: { id: 'id3' } }])
        expect(readInitialChannels).not.toHaveBeenCalled()
        expect(readInitialTimeline).not.toHaveBeenCalled()
      }
    } finally {
      navigation.destroy()
      await s.auth.signOut()
    }
  }
})

it('denial: access revoked while away shows no retained data on returning switch', async () => {
  const { navigation, go } = testNavigation('org-a', 'private-p')
  let hasAccess = true
  const readStartup = vi.fn(async (orgId: string, ch: string | null): Promise<Result<StartupFixture>> => {
    if (orgId === 'org-a' && ch === 'private-p') {
      return hasAccess
        ? startupOk(['public-a', 'private-p'], 'private-p', 5, [{ id: 'a1', name: 'Member A', deactivated: false }])
        : { ok: false, kind: 'http', status: 404, error: 'channel not found' }
    }
    return startupOk(['b1'], 'b1', 2)
  })
  const readInitialChannels = vi.fn(async () => ok(channelList(['public-a'])))
  const s = stack({ readStartup, readInitialChannels }, navigation)
  try {
    await s.auth.load()
    await settle()
    expect(s.sessions[0].topics.get('private-p').lines).toMatchObject([{ kind: 'message', message: { id: 'id5' } }])

    // Switch away to org-b; access to private-p is revoked while away.
    go('org-b', 'b1')
    await s.auth.selectOrganization('org-b')
    await settle()
    hasAccess = false
    s.seededAuthors.length = 0

    // Return to org-a with route pointing to private-p.
    go('org-a', 'private-p')
    await s.auth.selectOrganization('org-a')
    await settle()
    const returned = s.sessions.at(-1)!
    expect(returned.channels.get().channels.map(c => c.id)).toEqual(['public-a'])
    expect(returned.sync.get().channels['private-p'].state).toBe('unavailable')
    expect(returned.topics.get('private-p').lines).toEqual([])
    expect(s.nets.at(-1)!.socket.sent.filter(f => f.type === 'subscribe' && f.channel_id === 'private-p')).toHaveLength(0)
    const returnedLines = ['private-p', ...returned.channels.get().channels.map(c => c.id)]
      .flatMap(id => returned.topics.get(id).lines)
    expect(returnedLines.some(line => JSON.stringify(line).includes('a1') || JSON.stringify(line).includes('Member A'))).toBe(false)
    expect(s.seededAuthors).toEqual([])
    expect(s.auth.members).not.toBeNull()
    expect(s.auth.members!.authors.identities.get('a1')).toBeUndefined()
    expect(s.auth.members!.authors.mentionName('a1', 'メンバー', [])).toBe('メンバー')
  } finally {
    navigation.destroy()
    await s.auth.signOut()
  }
})

it('denial: in-flight pre-revoke /startup is discarded on returning switch after access is revoked while away', async () => {
  const { navigation, go } = testNavigation('org-a', 'private-p')
  const preRevokeStartup = deferred<Result<StartupFixture>>()
  const postRevokeStartup = deferred<Result<StartupFixture>>()
  const staleAuthors: DisplayIdentity[] = [{ id: 'stale-a1', name: 'Stale Member A', deactivated: false }]
  let orgACalls = 0
  const readStartup = vi.fn((orgId: string, ch: string | null): Promise<Result<StartupFixture>> => {
    if (orgId === 'org-a' && ch === 'private-p') {
      orgACalls++
      return orgACalls === 1 ? preRevokeStartup.promise : postRevokeStartup.promise
    }
    return Promise.resolve(startupOk(['b1'], 'b1', 2))
  })
  const readInitialChannels = vi.fn(async () => ok(channelList(['public-a'])))
  const s = stack({ readStartup, readInitialChannels }, navigation)
  try {
    // Initial load of org-a leaves pre-revoke /startup for private-p in flight.
    const initialLoad = s.auth.load()
    await settle()
    expect(orgACalls).toBe(1)

    // Switch away to org-b while org-a's pre-revoke /startup is still in flight; access is revoked while away.
    go('org-b', 'b1')
    await s.auth.selectOrganization('org-b')
    await settle()
    s.seededAuthors.length = 0

    // Return to org-a with route pointing to private-p while the fresh post-revoke /startup is pending.
    go('org-a', 'private-p')
    const returning = s.auth.selectOrganization('org-a')
    await settle()
    expect(orgACalls).toBe(2)

    // Stale in-flight pre-revoke /startup lands before the fresh returning response: must be discarded.
    preRevokeStartup.resolve(startupOk(['public-a', 'private-p'], 'private-p', 5, staleAuthors))
    await initialLoad
    await settle()
    expect(s.auth.session).toBeNull()
    expect(s.seededAuthors).toEqual([])

    // Fresh post-revoke /startup denies private-p; fallback Channel list exposes only public-a.
    postRevokeStartup.resolve({ ok: false, kind: 'http', status: 404, error: 'channel not found' })
    await returning
    await settle()
    const returned = s.sessions.at(-1)!
    expect(returned.channels.get().channels.map(c => c.id)).toEqual(['public-a'])
    expect(returned.sync.get().channels['private-p'].state).toBe('unavailable')
    expect(returned.topics.get('private-p').lines).toEqual([])
    expect(s.seededAuthors).toEqual([])
    expect(s.nets.at(-1)!.socket.sent.filter(f => f.type === 'subscribe' && f.channel_id === 'private-p')).toHaveLength(0)
  } finally {
    navigation.destroy()
    await s.auth.signOut()
  }
})

it('denial: revoke then re-grant during switch rejects a late pre-revoke response', async () => {
  // Part 1: stale in-flight /startup (data + authors) lands across revoke/re-grant before the fresh /startup lands.
  {
    const { navigation, go } = testNavigation('org-a', 'a1')
    const preRevokeStartup = deferred<Result<StartupFixture>>()
    const postRegrantStartup = deferred<Result<StartupFixture>>()
    const staleAuthors: DisplayIdentity[] = [{ id: 'stale-author', name: 'Stale', deactivated: false }]
    const freshAuthors: DisplayIdentity[] = [{ id: 'fresh-author', name: 'Fresh', deactivated: false }]
    let orgBCalls = 0
    const readStartup = vi.fn((orgId: string): Promise<Result<StartupFixture>> => {
      if (orgId === 'org-b') {
        orgBCalls++
        return orgBCalls === 1 ? preRevokeStartup.promise : postRegrantStartup.promise
      }
      return Promise.resolve(startupOk([`${orgId}-ch`], `${orgId}-ch`, 1))
    })
    const s = stack({ readStartup }, navigation)
    try {
      await s.auth.load()
      await settle()
      s.seededAuthors.length = 0

      // Start switch to org-b (pre-revoke /startup in flight).
      go('org-b', 'P')
      const firstSwitch = s.auth.selectOrganization('org-b')
      await settle()
      expect(orgBCalls).toBe(1)

      // Revoke then re-grant; fresh switch to org-b starts a new /startup while pre-revoke is still in flight.
      const secondSwitch = s.auth.selectOrganization('org-b')
      await settle()
      expect(orgBCalls).toBe(2)

      // Stale pre-revoke /startup lands before the fresh response: must not open a Session or seed stale authors.
      preRevokeStartup.resolve(startupOk(['P'], 'P', 2, staleAuthors))
      await firstSwitch
      await settle()
      expect(s.auth.session).toBeNull()
      expect(s.seededAuthors).toEqual([])

      // Fresh post-regrant /startup lands and populates only the fresh timeline and authors.
      postRegrantStartup.resolve(startupOk(['P'], 'P', 10, freshAuthors))
      await secondSwitch
      await settle()
      const session = s.sessions.at(-1)!
      expect(session.sync.get().channels.P.cursor).toBe(10)
      expect(session.topics.get('P').lines).toMatchObject([{ kind: 'message', message: { id: 'id10' } }])
      expect(s.seededAuthors).toEqual([{ organizationId: 'org-b', identities: freshAuthors }])
    } finally {
      navigation.destroy()
      await s.auth.signOut()
    }
  }

  // Part 2: in-session revoke then re-grant discards an unclaimed startup timeline and its authors before bootstrap.
  {
    const staleAuthors: DisplayIdentity[] = [{ id: 'pre-revoke-author', name: 'Pre-revoke', deactivated: false }]
    const readStartup = vi.fn(async (orgId: string): Promise<Result<StartupFixture>> => {
      if (orgId === 'org-b') return startupOk(['P'], 'P', 2, staleAuthors)
      return startupOk(['a1'], 'a1', 1)
    })
    const s = stack({ readStartup })
    try {
      await s.auth.load()
      await settle()
      s.seededAuthors.length = 0

      await s.auth.selectOrganization('org-b')
      const session = s.sessions.at(-1)!
      const net = s.nets.at(-1)!
      // Deliver revoke + re-grant before initialChannels/initialTimeline finish claiming the startup snapshot.
      net.timelines.P = ok(timelinePage('P', 10))
      net.event({ type: 'channel_access_revoked', channel_id: 'P' })
      net.event({ type: 'channel_access_gained', channel_id: 'P' })
      await settle()
      await session.sync.watch('P')
      await settle()

      expect(session.sync.get().channels.P.cursor).toBe(10)
      expect(session.topics.get('P').lines).toMatchObject([{ kind: 'message', message: { id: 'id10' } }])
      expect(s.seededAuthors).toEqual([])
    } finally {
      await s.auth.signOut()
    }
  }
})
