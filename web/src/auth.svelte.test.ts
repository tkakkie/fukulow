import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAuth, type AuthDeps, type SessionModel } from './auth.svelte'
import { tokenizeMessageBody } from './message-format'
import { channelsAdapter } from './channels.svelte'
import { createSession } from './session'
import { createInviteAcceptance } from './invite-acceptance'
import { inviteAcceptanceAdapter } from './invite-acceptance.svelte'
import { createMembers, watchMemberAccess } from './members'
import { membersAdapter } from './members.svelte'
import { listReplyChain, type ChannelList, type lookupAuthors, type listMembers, type MemberList, type Result, type TimelinePage } from './api'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import type { DraftStore } from './drafts'
import { channel, fakeNetwork, mount, ok, record, sentBy, settle, type FakeNetwork } from './adapter-test-helpers.svelte'
import { sessionEndedMessage, type AuthState } from './auth'
import { replyPage } from './topic-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const member = (id: string) => ({
  member: { id, name: id, role: 'owner' as const },
  organization: { organization_id: 'o', name: 'Org', capabilities: { can_invite: { allowed: true }, can_deactivate_members: { allowed: true }, can_manage_roles: { allowed: true }, can_create_channels: { allowed: true } } },
})

const identity = (id: string) => ({ account: { id, email: `${id}@example.com` }, organizations: [{ organization_id: 'o', name: 'Org', capabilities: { can_invite: { allowed: true }, can_deactivate_members: { allowed: true }, can_manage_roles: { allowed: true }, can_create_channels: { allowed: true } } }] })

/** Real controllers on fake transports; each opened session gets its own network, like a real page would. */
function stack(over: Partial<AuthDeps> = {}, holdMemberLists = false, replyFetch?: typeof fetch) {
  const nets: FakeNetwork[] = []
  const sessions: ReturnType<typeof createSession>[] = []
  const ended: (() => void)[] = []
  const closes: ReturnType<typeof vi.fn>[] = []
  const stores: DraftStore[] = []
  let signedIn = 'owner'
  const deps: AuthDeps = {
    restore: vi.fn(async () => ({ screen: 'signin' as const })),
    signIn: vi.fn(async (email: string) => { signedIn = email.split('@')[0]; return ok({ identity: identity(signedIn) }) as never }),
    setupAndSignIn: vi.fn(),
    signOut: vi.fn(async () => true),
    getOrganization: vi.fn(async () => ok(member(signedIn))),
    openSession(selfId, onEnded, organizationId, drafts, onIdentity, initialRole, accountSignal, initialCanCreateChannels, initialChannels): SessionModel {
      if (drafts) stores.push(drafts)
      const net = fakeNetwork()
      nets.push(net)
      ended.push(onEnded)
      const options = net.options(selfId)
      const session = createSession({ selfId, onEnded, ...options, organizationId, accountSignal, initialRole, initialCanCreateChannels, initialChannels,
        onIdentity, onIdentityInvalidated: () => onIdentity?.(null), sync: { ...options.sync, drafts },
        repliesApi: replyFetch ? { listReplyChain: (channel, anchor, query, signal) =>
          listReplyChain(organizationId, channel, anchor, query, replyFetch, signal) } : options.repliesApi })
      sessions.push(session)
      net.socket.onReady()
      const close = vi.fn(() => session.close())
      closes.push(close)
      return { holdActivity: holdMemberLists ? session.holdActivity : undefined, onMemberListRefresh: listener => watchMemberAccess(session.channels, session.sync, listener), channels: channelsAdapter(session.channels, session.channelCreation), sync: syncAdapter(session.sync), topics: id => topicsAdapter(session.topics, id), close }
    },
    ...over,
  }
  return { auth: createAuth(deps), deps, nets, sessions, ended, closes, stores }
}
type Stack = ReturnType<typeof stack>

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

it.each(['sign-in', 'restore', 'setup', 'Invite'] as const)('%s releases cookie mutation busy before a delayed Organization lookup, allowing switching and sign-out', async action => {
  const lookup = deferred<Awaited<ReturnType<AuthDeps['getOrganization']>>>()
  const s = stack({
    restore: vi.fn(async () => ({ screen: 'app' as const, identity: identity('owner') })),
    setupAndSignIn: vi.fn(async () => ({ state: { screen: 'app' as const, identity: identity('owner') } })),
  })
  if (action === 'Invite') await signInAs(s, 'owner')
  vi.mocked(s.deps.getOrganization).mockReturnValueOnce(lookup.promise)
  const pending = action === 'sign-in' ? s.auth.submitSignIn('owner@example.com', 'pw')
    : action === 'restore' ? s.auth.load()
    : action === 'setup' ? s.auth.submitSetup({ organization_name: 'Org', name: 'Owner', email: 'owner@example.com', password: 'test-only password', setup_token: 'test-only' })
    : s.auth.acceptInvitation(createInviteAcceptance({ organizationId: 'o', token: 'a'.repeat(64) }, async () => ok(member('owner'))), { email: 'owner@example.com', name: 'Owner' })
  await settle()
  expect(s.auth.view.screen).toBe('app')
  expect(s.auth.organizationStatus).toBe('loading')
  expect(s.auth.busy).toBe(false)

  await s.auth.selectOrganization('other')
  expect(s.auth.organizationStatus).toBe('ready')
  expect(s.auth.session).not.toBeNull()
  expect(await s.auth.signOut()).toBe(true)
  expect(s.deps.signOut).toHaveBeenCalledOnce()
  expect(s.auth.view.screen).toBe('signin')
  expect(s.auth.session).toBeNull()

  lookup.resolve(ok(member('owner')))
  await pending
  expect(s.auth.view.screen).toBe('signin')
  expect(s.auth.session).toBeNull()
  expect(s.auth.busy).toBe(false)
})

it('loading-timeout retry starts another restore while the first read is pending and fences its late result', async () => {
  const first = deferred<AuthState>()
  const retry = deferred<AuthState>()
  const s = stack({ restore: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise) })
  const pending = s.auth.load()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(s.auth.view.screen).toBe('loading')
  expect(s.auth.busy).toBe(false)
  const retried = s.auth.load()
  expect(s.deps.restore).toHaveBeenCalledTimes(2)
  first.resolve({ screen: 'app', identity: identity('stale') })
  await pending
  expect(s.auth.view.screen).toBe('loading')
  expect(s.deps.getOrganization).not.toHaveBeenCalled()
  retry.resolve({ screen: 'signin' })
  await retried
  expect(s.auth.view.screen).toBe('signin')
  expect(s.auth.busy).toBe(false)
})

it('sign-out during a pending restore fences the read without waiting for it', async () => {
  const restore = deferred<AuthState>()
  const s = stack({ restore: vi.fn(() => restore.promise) })
  const pending = s.auth.load()
  expect(await s.auth.signOut()).toBe(true)
  expect(s.deps.signOut).toHaveBeenCalledOnce()
  restore.resolve({ screen: 'app', identity: identity('stale') })
  await pending
  expect(s.auth.view.screen).toBe('signin')
  expect(s.deps.getOrganization).not.toHaveBeenCalled()
})

it('Organization switch cancels a throttled send and returning never revives its timer', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  const old = await openChannelA(s)
  void s.auth.session!.sync.channel('A').send('throttled')
  await settle()
  old.sends[0].resolve({ ok: false, kind: 'http', status: 429, retryAfterMs: 3000 })
  await settle()
  expect(s.auth.session!.sync.channel('A').timeline.pending[0].status).toBe('throttled')
  await s.auth.selectOrganization('other')
  await openChannelA(s)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(old.sends).toHaveLength(1)
  expect(old.socket.closed).toBe(true)
  await s.auth.selectOrganization('o')
  await openChannelA(s)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(s.auth.session!.sync.channel('A').timeline.pending).toEqual([])
  expect(old.sends).toHaveLength(1)
  expect(s.nets.at(-1)!.sends).toHaveLength(0)
  await s.auth.signOut()
  expect(vi.getTimerCount()).toBe(0)
})

async function signInAs(s: Stack, id: string) {
  expect(await s.auth.submitSignIn(`${id}@example.com`, 'pw')).toBe(true)
  await settle()
}
/** Opens Channel A with one history Message and confirms the subscription on the newest session. */
async function openChannelA(s: Stack, hasOlder = false) {
  const net = s.nets.at(-1)!
  net.pages.A = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0,  messages: [record(100)], has_more: hasOlder })
  net.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
  await settle()
  net.subscribed('A', 100)
  await settle()
  return net
}

it.each([401, 404])('Reply transport stays live through its deadline and unwatch for same-Account HTTP %s', async status => {
  const response = deferred<Response>()
  const fetch = vi.fn<typeof globalThis.fetch>(() => response.promise)
  const s = stack({}, false, fetch)
  await signInAs(s, 'first'); await openChannelA(s)
  const session = s.sessions[0]

  const opening = session.replies.open('A', record(100))
  await settle()
  const signal = fetch.mock.calls[0][1]?.signal
  expect(signal).toBeInstanceOf(AbortSignal)
  await vi.advanceTimersByTimeAsync(30_000); await opening
  expect(session.replies.get('A').error).toBe(true)
  expect(signal?.aborted).toBe(false)
  await session.sync.unwatch('A')
  expect(signal?.aborted).toBe(false)

  response.resolve(Response.json({ error: status === 404 ? 'organization_unavailable' : 'unauthorized' }, { status }))
  await settle()
  if (status === 401) expect(s.auth.view.screen).toBe('signin')
  else {
    expect(s.auth.view.screen).toBe('app')
    expect(session.sync.get().organization).toBe('unavailable')
    await s.auth.signOut()
  }
  expect(vi.getTimerCount()).toBe(0)
})

async function expectReplyAbortAfterAccountFence(status: number) {
  const response = deferred<Response>()
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockReturnValueOnce(response.promise)
    .mockImplementation(async () => {
      const anchor = record(100)
      return Response.json(replyPage({ history_generation: anchor.history_generation, root_id: anchor.id, as_of_seq: 100, messages: [anchor], has_more: false }))
    })
  const s = stack({}, false, fetch)
  await signInAs(s, 'first'); await openChannelA(s)
  const first = s.sessions[0], anchor = record(100)
  const opening = first.replies.open('A', anchor)
  await settle()
  const signal = fetch.mock.calls[0][1]?.signal
  const onAbort = vi.fn()
  signal?.addEventListener('abort', onAbort)
  await s.auth.selectOrganization('other')
  await opening
  expect(signal?.aborted).toBe(false)
  expect(first.replies.get('A').rootId).toBeNull()

  await s.auth.signOut()
  expect(signal?.aborted).toBe(true)
  expect(onAbort).toHaveBeenCalledOnce()
  await signInAs(s, 'next'); await openChannelA(s)
  const next = s.sessions.at(-1)!
  await next.replies.open('A', anchor)
  const snapshot = next.replies.get('A')
  expect(snapshot.messages.map(m => m.created_seq)).toEqual([100])
  expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(false)

  const oldReply = { ...record(101), reply_to: anchor.id, reply_root_id: anchor.id }
  response.resolve(Response.json(status === 200
    ? replyPage({ history_generation: anchor.history_generation, root_id: anchor.id, as_of_seq: 101, messages: [anchor, oldReply], has_more: false })
    : { error: status === 404 ? 'organization_unavailable' : 'unauthorized' }, { status }))
  await settle()
  expect(s.auth.view.screen).toBe('app')
  expect(next.sync.get().organization).toBe('available')
  expect(next.replies.get('A')).toBe(snapshot)
  expect(first.replies.get('A').rootId).toBeNull()
  await s.auth.signOut()
}

it('aborts Reply reads after the Account fence and ignores late results', async () => {
  for (const status of [200, 401, 404]) await expectReplyAbortAfterAccountFence(status)
})

describe('auth adapter: screens', () => {
  it('shows each screen change, and opens the session only for the app screen', async () => {
    const s = stack()
    const view = await mount(() => ({ screen: s.auth.view.screen, session: s.auth.session }))
    expect(view.last).toMatchObject({ screen: 'loading', session: null })
    await s.auth.load()
    await settle()
    expect(view.last).toMatchObject({ screen: 'signin', session: null })
    expect(s.nets).toHaveLength(0)

    await signInAs(s, 'm1')
    expect(view.last.screen).toBe('app')
    expect(view.last.session).not.toBeNull()
    expect(s.nets).toHaveLength(1)

    expect(await s.auth.signOut()).toBe(true)
    await settle()
    expect(view.last).toMatchObject({ screen: 'signin', session: null })
    await view.unmount()
  })

  it('shows sign-in and sign-out failures without leaving the current screen or session', async () => {
    const s = stack({ signIn: vi.fn(async () => ({ ok: false, kind: 'http', status: 401 }) as never) })
    expect(await s.auth.submitSignIn('a@example.com', 'bad')).toBe(false)
    expect(s.auth.error).toBe('メールアドレスまたはパスワードが正しくありません。')
    expect(s.auth.busy).toBe(false)
    expect(s.auth.view.screen).not.toBe('app')

    const ok2 = stack({ signOut: vi.fn(async () => false) })
    await signInAs(ok2, 'm1')
    expect(await ok2.auth.signOut()).toBe(false)
    expect(ok2.auth.error).toBe('サーバーに接続できません。しばらくしてからもう一度お試しください。')
    expect(ok2.auth.view.screen).toBe('app')
    expect(ok2.closes[0]).not.toHaveBeenCalled()
    expect(ok2.nets[0].socket.closed).toBe(false)
  })

  it('setup goes to the app, or back to Sign in with the notice the auth layer chose', async () => {
    const s = stack({ setupAndSignIn: vi.fn(async () => ({ state: { screen: 'app' as const, identity: identity('owner') } })) })
    const req = { organization_name: 'Org', name: 'A', email: 'a@example.com', password: 'x'.repeat(12), setup_token: 'tok' }
    expect(await s.auth.submitSetup(req)).toBe(true)
    expect(s.auth.view.screen).toBe('app')
    const failed = stack({ setupAndSignIn: vi.fn(async () => ({ error: 'failed' })) })
    expect(await failed.auth.submitSetup(req)).toBe(false)
    expect(failed.auth.error).toBe('failed')
    const done = stack({ setupAndSignIn: vi.fn(async () => ({ state: { screen: 'signin' as const, notice: 'n' } })) })
    expect(await done.auth.submitSetup(req)).toBe(true)
    expect(done.auth.view).toMatchObject({ screen: 'signin', notice: 'n' })
  })
})

describe('auth adapter: session lifetime belongs to Sign in .. sign-out / 4001, not to observers', () => {
  it('unmounting every observer keeps the connection and sync state; remounting shows the intervening updates', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    const a = () => s.auth.session!.sync.channel('A')
    const first = await mount(() => ({ history_generation: '00000000-0000-4000-8000-000000000515', timeline: a().timeline, live: a().live, channels: s.auth.session!.channels.state }))
    expect(first.last).toMatchObject({ live: true, timeline: { messages: [record(100)] } })

    await first.unmount() // what leaving the Workspace does
    expect(s.closes[0]).not.toHaveBeenCalled()
    expect(net.socket.closed).toBe(false)
    net.event({ type: 'message', kind: 'create', seq: (record(101)).created_seq, message: record(101) })
    void a().send('typed while away')
    await settle()
    const requests = net.history.length

    const again = await mount(() => ({ timeline: a().timeline, live: a().live }))
    expect(again.last.live).toBe(true)
    expect(again.last.timeline.messages.map((m) => m.created_seq)).toEqual([100, 101])
    expect(again.last.timeline.pending).toMatchObject([{ body: 'typed while away' }])
    expect(net.history).toHaveLength(requests)
    expect(net.sockets).toHaveLength(1)
    await again.unmount()
  })

  it('sign-out closes the session and its connection; its observers see nothing more', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    const old = s.auth.session!
    const view = await mount(() => old.sync.channel('A').timeline)
    expect(await s.auth.signOut()).toBe(true)
    await settle()
    expect(s.closes[0]).toHaveBeenCalledTimes(1)
    expect(net.socket.closed).toBe(true)
    const runs = view.values.length
    net.event({ type: 'message', kind: 'create', seq: (record(101)).created_seq, message: record(101) }) // a late event of the ended session
    await settle()
    expect(view.last.messages.map((m) => m.created_seq)).not.toContain(101)
    expect(view.values.length).toBe(runs)
    await view.unmount()
  })

  it('4001 ends the session: Sign in with a notice, connection closed, no reconnect', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    const view = await mount(() => ({ screen: s.auth.view, session: s.auth.session }))
    net.socket.onClose(4001)
    await settle()
    expect(view.last.screen).toMatchObject({ screen: 'signin', notice: 'セッションが終了しました。もう一度ログインしてください。' })
    expect(view.last.session).toBeNull()
    expect(s.closes[0]).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.nets).toHaveLength(1)
    expect(net.sockets).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    await view.unmount()
  })

  it('a 401 on a send ends the session the same way', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('hi')
    await settle()
    net.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view).toMatchObject({ screen: 'signin', notice: expect.any(String) })
    expect(s.auth.session).toBeNull()
    expect(net.socket.closed).toBe(true)
  })

  it('an unavailable Channel stays in the session: no sign-out and no automatic retry', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    net.event({ type: 'error', channel_id: 'A', code: 'channel_not_found' })
    await settle()
    const history = net.history.length
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(s.auth.view.screen).toBe('app')
    expect(s.auth.session!.sync.channel('A').timeline.status).toBe('unavailable')
    expect(net.history).toHaveLength(history)
    expect(s.closes[0]).not.toHaveBeenCalled()
  })

  it('author lookup Membership loss preserves the Workspace history draft and pending send until explicit Organization re-selection', async () => {
    vi.useFakeTimers()
    const finishes: ((result: Awaited<ReturnType<typeof lookupAuthors>>) => void)[] = []
    const lookup = vi.fn(() => new Promise<Awaited<ReturnType<typeof lookupAuthors>>>(resolve => { finishes.push(resolve) }))
    const listMembers = vi.fn(async () => ok({ members: [{ id: 'known', name: 'Known', role: 'member' as const }] }))
    const s = stack({
      openMembers: (id, ended, unavailable) => membersAdapter(createMembers(id, ended, unavailable, {
        listMembers, lookupAuthors: lookup,
        changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
      })),
    })
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    const session = s.auth.session!, members = s.auth.members!
    expect(listMembers).not.toHaveBeenCalled()
    await members.load()
    const ch = session.sync.channel('A')
    void ch.send('pending text')
    await settle()
    ch.setDraft('draft text')
    members.authors.watch(['known', 'unknown'])
    await settle()
    members.authors.watch(['known', 'unknown', 'late'])
    await settle()
    const displayed = await mount(() => ({
      session: s.auth.session, organization: s.auth.organization, status: s.auth.organizationStatus,
      timeline: s.auth.session?.sync.channel('A').timeline,
      draft: s.auth.session?.sync.channel('A').composer.draft,
    }))
    finishes[0]({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
    await settle()
    expect(displayed.last).toMatchObject({
      session, organization: member('m1'), status: 'unavailable', draft: 'draft text',
      timeline: { messages: [record(100)], pending: [{ body: 'pending text', status: 'failed', retryable: false }] },
    })
    expect(s.closes[0]).not.toHaveBeenCalled()
    expect(net.socket.closed).toBe(true)
    const historyCount = net.history.length
    members.authors.watch(['another']); members.authors.retry(); await members.load()
    await vi.advanceTimersByTimeAsync(60_000)
    await settle()
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(listMembers).toHaveBeenCalledTimes(1)
    expect(net.history).toHaveLength(historyCount)
    expect(net.sends).toHaveLength(1)
    expect(net.sockets).toHaveLength(1)
    expect(members.authors.identities.get('known')?.name).toBe('Known')

    await s.auth.selectOrganization('o')
    expect(s.auth.session).not.toBe(session)
    expect(s.auth.organizationStatus).toBe('ready')
    s.auth.members!.authors.watch(['unknown'])
    await settle()
    expect(lookup).toHaveBeenCalledTimes(3)
    // A same-Account late 401 remains authoritative even after explicit re-selection.
    finishes[1]({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view.screen).toBe('signin')
    await displayed.unmount()
  })
})

describe('auth adapter: a new session never shows the old one', () => {
  it('replacing the session closes the old one; its Messages, pending sends and late results stay out of the new one', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('secret of m1')
    await settle()
    const oldTimeline = s.auth.session!.sync.channel('A')

    await signInAs(s, 'm2') // another Member signs in on the same page without a sign-out in between
    expect(s.closes[0]).toHaveBeenCalledTimes(1)
    expect(first.socket.closed).toBe(true)
    const second = s.nets[1]
    const view = await mount(() => s.auth.session!.sync.channel('A').timeline)
    expect(view.last).toMatchObject({ status: 'loading', messages: [], pending: [] })
    expect(s.auth.session!.sync.channel('A')).not.toBe(oldTimeline)

    second.pages.A = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(500)]).at(-1)?.created_seq ?? 0,  messages: [record(500)], has_more: false })
    second.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
    await settle()
    second.subscribed('A', 500)
    // everything the old session still delivers
    first.sends[0].resolve(ok(sentBy('m1', 101, 'm1-c1', 'secret of m1')))
    first.socket.onEvent({ type: 'message', kind: 'create', seq: (record(101)).created_seq, message: record(101) })
    first.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A'), channel('old-only')] }))
    await settle()
    expect(view.last).toMatchObject({ status: 'ready', messages: [record(500)], pending: [] })
    expect(s.auth.session!.channels.state.channels.map((c) => c.id)).toEqual(['A'])
    expect(JSON.stringify(view.last)).not.toContain('secret of m1')
    await view.unmount()
  })

  it('an old session ending after it was replaced does not sign out the new one', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    await signInAs(s, 'm2')
    s.ended[0]() // e.g. the old controller's 401/4001 arriving late
    await settle()
    expect(s.auth.view.screen).toBe('app')
    expect(s.auth.session).not.toBeNull()
    expect(s.closes[1]).not.toHaveBeenCalled()
  })

  it('the Channel list and Channel creation of the previous session are not applied to the next one', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const old = s.auth.session!
    const creating = old.channels.create('general', 'public') // unanswered for now
    await settle()
    expect(await s.auth.signOut()).toBe(true)

    await signInAs(s, 'm2')
    const [first, second] = s.nets
    second.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('mine')] }))
    await settle()
    // The old session's answers arrive after the new session is up.
    first.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('theirs')] }))
    first.creates[0].resolve(ok(channel('general')))
    expect(await creating).toEqual({ error: 'セッションが終了しました。もう一度ログインしてください。' })
    await settle()
    expect(s.auth.session!.channels.state).toMatchObject({channels: [{ id: 'mine' }], selectedId: 'mine' })
    expect(old.channels.state.channels).toEqual([])
    expect(first.history).toEqual([])
    expect(second.history.map((h) => h.channel)).toEqual(['mine'])
  })
})

describe('Organization selection fences data within one Account Session', () => {
  it('late Messages, send ACKs and Channel REST responses cannot change the selected Organization', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('old Organization')
    const oldList = s.auth.session!.channels.load()
    await settle()
    await s.auth.selectOrganization('other')
    const second = s.nets[1]
    second.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('B')] }))
    await settle()
    first.sends[0].resolve(ok(sentBy('m1', 101, 'm1-c1', 'old Organization')))
    first.socket.onEvent({ type: 'message', kind: 'create', seq: (record(102)).created_seq, message: record(102) })
    first.lists[1].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('old-only')] }))
    await oldList
    await settle()
    expect(first.socket.closed).toBe(true)
    expect(s.auth.selectedOrganizationId).toBe('other')
    expect(s.auth.session!.channels.state.channels.map(c => c.id)).toEqual(['B'])
    expect(s.auth.session!.sync.channel('A').timeline).toMatchObject({ messages: [], pending: [] })
    expect(s.auth.view.screen).toBe('app')
  })

  it('a late send 401 after a switch still signs out the same Account Session', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('old request')
    await settle()
    await s.auth.selectOrganization('other')
    first.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view).toMatchObject({ screen: 'signin', notice: expect.any(String) })
    expect(s.auth.session).toBeNull()
    expect(s.nets[1].socket.closed).toBe(true)
  })

  it('a late Channel REST 401 after a switch still signs out the same Account Session', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = s.nets[0]
    await s.auth.selectOrganization('other')
    first.lists[0].resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view.screen).toBe('signin')
  })

  it('a late 401 from a replaced Account Session is ignored', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('old account')
    await settle()
    await signInAs(s, 'm2')
    first.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    first.lists[0].resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view.screen).toBe('app')
    expect(s.nets[1].socket.closed).toBe(false)
  })

  async function oldMemberResponse(source: 'author lookup' | 'Member list', replacement: 'Organization selection' | 'Account') {
    const finishes: ((result: Result<never>) => void)[] = []
    const lookup = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishes.push(resolve) }))
    const list = vi.fn<typeof listMembers>(async () => ok({ members: [] }))
    const s = stack({
      openMembers: (id, ended, unavailable) => membersAdapter(createMembers(id, ended, unavailable, {
        listMembers: list, lookupAuthors: lookup,
        changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
      })),
    })
    await signInAs(s, 'm1')
    const old = s.auth.members!
    if (source === 'author lookup') {
      old.authors.watch(['a']); await settle()
      old.authors.watch(['b']); await settle()
    } else {
      list.mockImplementationOnce(() => new Promise(resolve => { finishes.push(resolve) }))
        .mockImplementationOnce(() => new Promise(resolve => { finishes.push(resolve) }))
      void old.load(); void old.load()
    }
    expect(finishes).toHaveLength(2)
    if (replacement === 'Account') await signInAs(s, 'm2')
    else await s.auth.selectOrganization('o') // Re-selecting the same Organization still replaces its lifetime.
    const current = s.auth.session!, members = s.auth.members!
    finishes[0]({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
    await settle()
    expect(s.auth.view.screen).toBe('app')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.auth.session).toBe(current)
    await members.load()
    members.authors.watch(['fresh']); await settle()
    expect(list).toHaveBeenLastCalledWith('o')
    expect(lookup).toHaveBeenLastCalledWith('o', { ids: ['fresh'] })
    finishes[1]({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view.screen).toBe(replacement === 'Account' ? 'app' : 'signin')
    if (replacement === 'Account') expect(s.auth.session).toBe(current)
  }

  it('fences old author lookup 404s after Organization re-selection while late 401 ends the same Account Session', () => oldMemberResponse('author lookup', 'Organization selection'))
  it('fences old Member-list 404s after Organization re-selection while late 401 ends the same Account Session', () => oldMemberResponse('Member list', 'Organization selection'))
  it('fences old author lookup 404s and 401s after Account replacement', () => oldMemberResponse('author lookup', 'Account'))
  it('fences old Member-list 404s and 401s after Account replacement', () => oldMemberResponse('Member list', 'Account'))

  it('Membership loss is terminal only for its Organization and switching to another remains possible', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    first.socket.onClose(4003)
    await settle()
    expect(s.auth.organizationStatus).toBe('unavailable')
    expect(s.auth.view.screen).toBe('app')
    await s.auth.selectOrganization('other')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.nets).toHaveLength(2)
    vi.mocked(s.deps.getOrganization).mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
    await s.auth.selectOrganization('o')
    expect(s.auth.organizationStatus).toBe('unavailable')
    expect(s.nets).toHaveLength(2)
    const calls = vi.mocked(s.deps.getOrganization).mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.deps.getOrganization).toHaveBeenCalledTimes(calls)
    // Re-invited Membership is checked only after explicit user action; start fresh sync state.
    await s.auth.selectOrganization('o')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.nets).toHaveLength(3)
    expect(s.auth.session!.sync.channel('A').timeline.messages).toEqual([])
  })
})

it('a late Organization identity response is fenced after switching, but its same-Account 401 remains authoritative', async () => {
  let resolve!: (result: Awaited<ReturnType<AuthDeps['getOrganization']>>) => void
  const s = stack({ getOrganization: vi.fn(async (id: string): ReturnType<AuthDeps['getOrganization']> => id === 'held'
    ? new Promise(r => { resolve = r }) : ok(member('m1'))) })
  await signInAs(s, 'm1')
  const old = s.auth.selectOrganization('held')
  await s.auth.selectOrganization('other')
  resolve(ok({ ...member('old'), organization: { ...member('old').organization, organization_id: 'held', name: 'Old' } }))
  await old
  expect(s.auth.selectedOrganizationId).toBe('other')
  expect(s.auth.organization!.member.id).toBe('m1')
  expect(s.nets).toHaveLength(2)

  const unauthorized = s.auth.selectOrganization('held')
  await s.auth.selectOrganization('other')
  resolve({ ok: false, kind: 'http', status: 401 })
  await unauthorized
  expect(s.auth.view.screen).toBe('signin')
  expect(s.auth.session).toBeNull()
})

it('shows context-specific 400 and wait-before-retrying 429 messages on sign-in, and clears sign-out errors on Organization switch', async () => {
  const s400 = stack({ signIn: vi.fn(async () => ({ ok: false, kind: 'http', status: 400 }) as never) })
  expect(await s400.auth.submitSignIn('bad', 'x')).toBe(false)
  expect(s400.auth.error).not.toContain('12文字')
  expect(s400.auth.error).toContain('入力内容を確認してください')

  const s429 = stack({ signIn: vi.fn(async () => ({ ok: false, kind: 'http', status: 429 }) as never) })
  expect(await s429.auth.submitSignIn('a@example.com', 'pw')).toBe(false)
  expect(s429.auth.error).toContain('しばらく待ってから')

  let finishSignOut!: (ok: boolean) => void
  const orgSwitch = stack({
    signOut: vi.fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(() => new Promise(r => { finishSignOut = r })),
  })
  await signInAs(orgSwitch, 'm1')
  expect(await orgSwitch.auth.signOut()).toBe(false)
  expect(orgSwitch.auth.error).not.toBe('')

  await orgSwitch.auth.selectOrganization('other')
  expect(orgSwitch.auth.error).toBe('')
  expect(orgSwitch.auth.selectedOrganizationId).toBe('other')

  // An in-flight failed signOut started before switching Organizations does not re-populate error.
  const pendingSignOut = orgSwitch.auth.signOut()
  await orgSwitch.auth.selectOrganization('o')
  finishSignOut(false)
  expect(await pendingSignOut).toBe(false)
  expect(orgSwitch.auth.error).toBe('')
})

it('a new Account with no Organizations clears the previous unavailable Organization status', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  s.nets[0].socket.onClose(4003)
  await settle()
  expect(s.auth.organizationStatus).toBe('unavailable')
  vi.mocked(s.deps.signIn).mockResolvedValueOnce(ok({ identity: { account: { id: 'empty', email: 'empty@example.com' }, organizations: [] } }) as never)
  await signInAs(s, 'empty')
  expect(s.auth.view.screen).toBe('app')
  expect(s.auth.organizationStatus).toBe('loading')
  expect(s.auth.organization).toBeNull()
  expect(s.auth.selectedOrganizationId).toBe('')
  expect(s.auth.session).toBeNull()
})

it('accepting an Invite rechecks Membership in the current Account Session; replaced-Account acceptance is fenced', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  s.nets[0].socket.onClose(4003)
  await settle()
  const invitation = inviteAcceptanceAdapter(createInviteAcceptance({ organizationId: 'o', token: 'a'.repeat(64) }, vi.fn(async () => ok(member('m1')))))
  await s.auth.acceptInvitation(invitation, { email: 'm1@example.com', name: 'Member', password: null })
  expect(s.auth.organizationStatus).toBe('ready')
  expect(s.nets).toHaveLength(2)
  let finish!: (result: Awaited<ReturnType<AuthDeps['getOrganization']>>) => void
  const late = inviteAcceptanceAdapter(createInviteAcceptance({ organizationId: 'old', token: 'b'.repeat(64) }, () => new Promise(r => { finish = r })))
  const accepting = s.auth.acceptInvitation(late, { email: 'm1@example.com', name: 'Member', password: null })
  expect(await s.auth.submitSignIn('m2@example.com', 'pw')).toBe(false)
  s.ended.at(-1)!()
  finish(ok(member('m1')))
  await accepting
  expect(late.state).toMatchObject({ available: true, accepted: false, busy: false })
  await signInAs(s, 'm2')
  expect(s.auth.organization!.member.id).toBe('m2')
  expect(s.nets).toHaveLength(3)
})

it('Invite session 401 ends the app but preserves the Invite through explicit sign-out and matching Account sign-in', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  const api = vi.fn()
    .mockResolvedValueOnce({ ok: false, kind: 'http', status: 401 })
    .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'invite_sign_in_required' })
    .mockResolvedValueOnce(ok(member('m1')))
  const invitation = inviteAcceptanceAdapter(createInviteAcceptance({ organizationId: 'o', token: 'a'.repeat(64) }, api))
  const input = { email: 'm1@example.com', name: 'Member', password: null }
  const observed = await mount(() => invitation.state)
  await s.auth.acceptInvitation(invitation, input)
  await settle()
  expect(s.auth.view.screen).toBe('signin')
  expect(s.closes[0]).toHaveBeenCalledOnce()
  expect(observed.last).toMatchObject({ available: true, sessionRejected: true })
  expect(s.deps.signOut).not.toHaveBeenCalled()
  vi.mocked(s.deps.signOut).mockResolvedValueOnce(false)
  await s.auth.signOutAndContinue(invitation)
  expect(s.auth.error).toBe('')
  expect(invitation.state.error).toContain('ログアウトできませんでした')
  expect(invitation.state.sessionRejected).toBe(true)
  expect(api).toHaveBeenCalledOnce()
  await s.auth.signOutAndContinue(invitation)
  await settle()
  expect(s.deps.signOut).toHaveBeenCalledTimes(2)
  expect(observed.last).toMatchObject({ available: true, sessionRejected: false, error: '' })
  expect(api).toHaveBeenCalledOnce()
  await s.auth.acceptInvitation(invitation, input)
  expect(invitation.state.error).toContain('このアドレスのアカウントでログイン')
  expect(invitation.state.sessionRejected).toBe(false)
  await signInAs(s, 'm1')
  expect(api).toHaveBeenCalledTimes(2)
  await s.auth.acceptInvitation(invitation, input)
  expect(invitation.state.accepted).toBe(true)
  expect(s.auth.organization!.member.id).toBe('m1')
  await observed.unmount()
  await s.auth.signOut()
})

it('Account Session drafts survive Organization re-selection and A to B to A with the same Channel id', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  await openChannelA(s)
  s.auth.session!.sync.channel('A').setDraft('組織Aの下書き')
  await s.auth.selectOrganization('other')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('')
  s.auth.session!.sync.channel('A').setDraft('組織Bの下書き')
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('組織Aの下書き')
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('組織Aの下書き')
  await s.auth.selectOrganization('other')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('組織Bの下書き')
  await s.auth.signOut()
})

it('sign-out, expiry, 401 and Account replacement drop every Organization draft', async () => {
  for (const end of ['sign-out', 'expiry', '401', 'Account replacement'] as const) {
    const s = stack()
    await signInAs(s, 'm1')
    await openChannelA(s)
    s.auth.session!.sync.channel('A').setDraft('組織Aの下書き')
    await s.auth.selectOrganization('other')
    const net = await openChannelA(s)
    const a = s.auth.session!.sync.channel('A')
    a.setDraft('組織Bの下書き')
    expect(s.auth.hasUnsavedChanges()).toBe(true)
    if (end === 'sign-out') await s.auth.signOut()
    else if (end === 'expiry') net.socket.onClose(4001)
    else if (end === '401') {
      void a.send('401になる送信')
      await settle()
      net.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    } else await signInAs(s, 'm2')
    await settle()
    // Check before signing in again: that must not mask a failure to clear on Session end.
    expect(s.auth.hasUnsavedChanges(), end).toBe(false)
    if (end !== 'Account replacement') await signInAs(s, 'm1')
    expect(s.auth.session!.sync.channel('A').composer.draft, end).toBe('')
    await s.auth.selectOrganization('other')
    expect(s.auth.session!.sync.channel('A').composer.draft, end).toBe('')
    await s.auth.signOut()
  }
})

it.each(['sign-out', '4001', '401', 'Account change'] as const)(
  'late send completions and old draft intents cannot repopulate drafts after %s', async end => {
    for (const outcome of ['refusal', 'ACK'] as const) {
      const s = stack()
      await signInAs(s, 'm1')
      const net = await openChannelA(s)
      const old = s.auth.session!.sync.channel('A')
      old.setDraft('送信する本文')
      const pending = old.submit()
      const send = net.sends[0]
      expect(old.timeline.pending).toHaveLength(1)
      if (end === 'sign-out') await s.auth.signOut()
      else if (end === '4001') net.socket.onClose(4001)
      else if (end === '401') {
        void old.send('別の送信')
        net.sends[1].resolve({ ok: false, kind: 'http', status: 401 })
      } else await signInAs(s, 'm2')
      await settle()
      expect(s.auth.hasUnsavedChanges()).toBe(false)
      send.resolve(outcome === 'refusal' ? { ok: false, kind: 'http', status: 400 }
        : ok(sentBy('m1', 101, send.body.client_message_id, send.body.body)))
      await pending
      await settle()
      expect(s.stores[0].hasDrafts()).toBe(false)
      expect(s.auth.hasUnsavedChanges()).toBe(false)
      if (end !== 'Account change') await signInAs(s, 'm1')
      const current = s.auth.session!.sync.channel('A')
      expect(current.composer.draft).toBe('')
      // Retained old adapters must not restore, insert or erase the new Session's drafts.
      expect(old.restore(send.body.client_message_id)).toBe(false)
      old.setDraft('古いセッションの下書き')
      expect(s.auth.hasUnsavedChanges()).toBe(false)
      current.setDraft('新しいセッションの下書き')
      old.setDraft('')
      expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe('新しいセッションの下書き')
      await s.auth.selectOrganization('o')
      expect(s.auth.session!.sync.channel('A').composer.draft).toBe('新しいセッションの下書き')
      await s.auth.signOut()
    }
  },
)

it('a late refusal after an Organization switch restores only its unedited draft and leaves the selected Organization alone', async () => {
  for (const edit of ['untouched', 'typed then cleared', 'new text', 'reopened then cleared', 'settled', 'Channel access lost'] as const) {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    const a = s.auth.session!.sync.channel('A')
    a.setDraft('送信する本文')
    const pending = a.submit()
    const send = net.sends[0]
    if (edit === 'typed then cleared' || edit === 'new text') a.setDraft('編集中の下書き')
    if (edit === 'typed then cleared') a.setDraft('')
    if (edit === 'settled') {
      net.event({ type: 'message', kind: 'create', seq: (sentBy('m1', 101, send.body.client_message_id, send.body.body)).created_seq, message: sentBy('m1', 101, send.body.client_message_id, send.body.body) })
      await settle()
      expect(a.timeline.pending).toHaveLength(0)
    }
    if (edit === 'Channel access lost') {
      net.event({ type: 'channel_access_lost', channel_id: 'A' })
      await settle()
      expect(a.timeline.status).toBe('unavailable')
    }
    await s.auth.selectOrganization('other')
    const b = s.auth.session!.sync.channel('A')
    b.setDraft('組織Bの下書き')
    if (edit === 'reopened then cleared') {
      await s.auth.selectOrganization('o')
      const reopened = s.auth.session!.sync.channel('A')
      reopened.setDraft('新しく編集した下書き')
      reopened.setDraft('')
      await s.auth.selectOrganization('other')
    }
    send.resolve({ ok: false, kind: 'http', status: 400 })
    await pending
    await settle()
    const expected = edit === 'untouched' ? '送信する本文' : edit === 'new text' ? '編集中の下書き' : ''
    expect(s.stores[0].get({ organizationId: 'o', channelId: 'A' }), edit).toBe(expected)
    expect(s.stores.at(-1)!.get({ organizationId: 'other', channelId: 'A' }), edit).toBe('組織Bの下書き')
    expect(s.auth.session!.sync.channel('A').composer.draft, edit).toBe('組織Bの下書き')
    await s.auth.selectOrganization('o')
    expect(s.auth.session!.sync.channel('A').composer.draft, edit).toBe(expected)
    expect(s.auth.hasUnsavedChanges()).toBe(true)
    await s.auth.signOut()
  }
})

/** Return before the old send answers, with an observed Composer and a cached Channel extra. */
async function returnWithPendingSend(timedOut = false, target: 'channel' | 'new topic' | 'topic' = 'channel') {
  const s = stack()
  await signInAs(s, 'm1')
  const first = await openChannelA(s)
  const old = s.auth.session!.sync.channel('A')
  const oldComposer = target === 'topic' ? old.topic('T') : old
  oldComposer.setDraft('送信する本文')
  if (target === 'new topic') old.setTopicDraft('仕様相談')
  const pending = target === 'topic' ? old.topic('T').submit('仕様相談') : old.submit()
  if (timedOut) {
    await vi.advanceTimersByTimeAsync(30_000)
    expect(old.timeline.pending).toMatchObject([{ status: 'failed', retryable: true }])
  }
  await s.auth.selectOrganization('other')
  await openChannelA(s)
  s.auth.session!.sync.channel('A').setDraft('組織Bの下書き')
  await s.auth.selectOrganization('o')
  const returned = await openChannelA(s, true)
  const current = s.auth.session!.sync.channel('A')
  // Topic bootstrap exposes only W to sync. Load an unfiltered window with older history
  // before exercising sync's older-page error (projection paging has separate state).
  await current.loadLatest()
  // Keep a non-draft extra cached: a store-only write must update it and notify the adapter.
  returned.pages.A = { ok: false, kind: 'network' }
  await current.loadOlder()
  await settle()
  const composer = await mount(() => target === 'topic'
    ? { ...current.timeline, ...current.composer, ...current.topic('T').composer }
    : { ...current.timeline, ...current.composer })
  expect(composer.last).toMatchObject({ draft: '', olderError: true, pending: [] })
  // Closing cancels the old wait; cancellation alone never restores text.
  expect(await pending).toBe(true)
  return { s, send: first.sends[0], current, composer }
}

it('A to B to A shows a late 409 restore in the current Composer without user action', async () => {
  const { s, send, composer } = await returnWithPendingSend()
  send.resolve({ ok: false, kind: 'http', status: 409 })
  await settle()
  expect(composer.last).toMatchObject({ draft: '送信する本文', olderError: true, pending: [] })
  expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe('送信する本文')
  expect(s.stores.at(-1)!.get({ organizationId: 'other', channelId: 'A' })).toBe('組織Bの下書き')
  await composer.unmount()
  await s.auth.signOut()
})

it.each(['new text', 'typed then cleared'] as const)(
  'A to B to A preserves current Composer edits after a late 409: %s', async edit => {
    const { s, send, current, composer } = await returnWithPendingSend()
    current.setDraft('新しく編集した下書き')
    if (edit === 'typed then cleared') current.setDraft('')
    await settle()
    const expected = edit === 'new text' ? '新しく編集した下書き' : ''
    expect(composer.last.draft).toBe(expected)
    send.resolve({ ok: false, kind: 'http', status: 409 })
    await settle()
    expect(composer.last.draft).toBe(expected)
    expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe(expected)
    await composer.unmount()
    await s.auth.signOut()
  },
)

it.each(['ACK', 'network', 'timeout', '503'] as const)(
  'A to B to A never restores an ACK or unknown outcome in the current Composer: %s', async outcome => {
    const { s, send, composer } = await returnWithPendingSend(outcome === 'timeout')
    send.resolve(outcome === 'ACK' ? ok(sentBy('m1', 101, send.body.client_message_id, send.body.body))
      : outcome === 'network' || outcome === '503' ? { ok: false, kind: 'network' }
        : { ok: false, kind: 'http', status: 409 })
    await settle()
    expect(composer.last).toMatchObject({ draft: '', pending: [] })
    expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe('')
    await composer.unmount()
    await s.auth.signOut()
  },
)

it.each(['new topic', 'topic'] as const)(
  'A to B to A restores a late refusal into the current %s Composer with its Topic intent', async target => {
    const { s, send, current, composer } = await returnWithPendingSend(false, target)
    if (target === 'topic') current.setDraft('チャンネルに残す下書き')
    send.resolve({ ok: false, kind: 'http', status: 409 })
    await settle()
    expect(composer.last).toMatchObject({ draft: '送信する本文', olderError: true, pending: [] })
    expect(composer.last.topicDraft).toBe(target === 'new topic' ? '仕様相談' : '')
    expect(current.composer.draft).toBe(target === 'topic' ? 'チャンネルに残す下書き' : '送信する本文')
    expect(current.topic('other-topic').composer.draft).toBe('')
    expect(s.stores.at(-1)!.get({ organizationId: 'other', channelId: 'A' })).toBe('組織Bの下書き')
    await composer.unmount()
    // Restored text and Topic intent must survive another controller lifetime.
    await s.auth.selectOrganization('other')
    await s.auth.selectOrganization('o')
    const reopened = s.auth.session!.sync.channel('A')
    expect(target === 'topic' ? reopened.topic('T').composer.draft : reopened.composer.draft).toBe('送信する本文')
    expect(reopened.composer.topicDraft).toBe(target === 'new topic' ? '仕様相談' : '')
    await s.auth.signOut()
  },
)

it.each(['new topic', 'topic'] as const)(
  'A to B to A protects edits to the current %s draft from an old refusal', async target => {
    for (const clear of [false, true]) {
      const { s, send, current, composer } = await returnWithPendingSend(false, target)
      if (target === 'topic') {
        current.topic('T').setDraft('新しい本文')
        if (clear) current.topic('T').setDraft('')
      } else {
        // Editing only the Topic name must advance the shared draft revision too.
        current.setTopicDraft('新しいトピック')
        if (clear) current.setTopicDraft('')
      }
      await settle()
      send.resolve({ ok: false, kind: 'http', status: 409 })
      await settle()
      expect(composer.last.draft).toBe(target === 'topic' && !clear ? '新しい本文' : '')
      expect(composer.last.topicDraft).toBe(target === 'new topic' && !clear ? '新しいトピック' : '')
      await composer.unmount()
      await s.auth.signOut()
    }
  },
)

it.each(['new topic', 'topic'] as const)(
  'A to B to A never restores an ACK or unknown send into the %s Composer', async target => {
    for (const outcome of ['ACK', 'network', 'timeout', '503'] as const) {
      const { s, send, composer } = await returnWithPendingSend(outcome === 'timeout', target)
      send.resolve(outcome === 'ACK' ? ok({ ...sentBy('m1', 101, send.body.client_message_id, send.body.body), topic_id: 'T' })
        : outcome === 'network' || outcome === '503' ? { ok: false, kind: 'network' }
          : { ok: false, kind: 'http', status: 409 })
      await settle()
      expect(composer.last).toMatchObject({ draft: '', topicDraft: '', pending: [] })
      await composer.unmount()
      await s.auth.signOut()
    }
  },
)

it('Topic drafts and Channel topicDraft survive Organization switches, including a Topic name without a body', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  const old = s.auth.session!.sync.channel('A')
  old.setTopicDraft('仕様相談')
  await s.auth.selectOrganization('other')
  // A Topic name alone is still an unsaved draft, outside the old controller.
  expect(s.auth.hasUnsavedChanges()).toBe(true)
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer).toMatchObject({ draft: '', topicDraft: '仕様相談' })
  s.auth.session!.sync.channel('A').topic('T').setDraft('トピックの下書き')
  await s.auth.selectOrganization('other')
  expect(s.auth.hasUnsavedChanges()).toBe(true)
  const other = s.auth.session!.sync.channel('A')
  expect(other.composer.topicDraft).toBe('')
  expect(other.topic('T').composer.draft).toBe('')
  other.setTopicDraft('組織Bのトピック')
  other.topic('T').setDraft('組織Bの下書き')
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer).toMatchObject({ draft: '', topicDraft: '仕様相談' })
  expect(s.auth.session!.sync.channel('A').topic('T').composer.draft).toBe('トピックの下書き')
  await s.auth.signOut()
})

it.each(['new topic', 'topic'] as const)(
  'settlement, Channel access loss and Account Session end fence late %s draft restores', async target => {
    for (const end of ['settled', 'Channel access lost', 'sign-out', '4001', '401', 'Account change'] as const) {
      const s = stack()
      await signInAs(s, 'm1')
      const net = await openChannelA(s)
      const old = s.auth.session!.sync.channel('A')
      const oldComposer = target === 'topic' ? old.topic('T') : old
      oldComposer.setDraft('送信する本文')
      if (target === 'new topic') old.setTopicDraft('仕様相談')
      const pending = target === 'topic' ? old.topic('T').submit('仕様相談') : old.submit()
      const send = net.sends[0]
      if (end === 'settled') {
        net.event({ type: 'message', kind: 'create', seq: ({ ...sentBy('m1', 101, send.body.client_message_id, send.body.body), topic_id: 'T' }).created_seq, message: { ...sentBy('m1', 101, send.body.client_message_id, send.body.body), topic_id: 'T' } })
        await settle()
        expect(old.timeline.pending).toEqual([])
      } else if (end === 'Channel access lost') {
        net.event({ type: 'channel_access_lost', channel_id: 'A' })
        await settle()
        expect(old.timeline.status).toBe('unavailable')
      }
      await s.auth.selectOrganization('other')
      if (end === 'sign-out') await s.auth.signOut()
      else if (end === '4001') s.nets.at(-1)!.socket.onClose(4001)
      else if (end === '401') {
        void s.auth.session!.sync.channel('A').send('401になる送信')
        s.nets.at(-1)!.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
      } else if (end === 'Account change') await signInAs(s, 'm2')
      await settle()
      send.resolve({ ok: false, kind: 'http', status: 409 })
      expect(await pending).toBe(true)
      await settle()
      expect(s.stores.at(-1)!.hasDrafts(), end).toBe(false)
      if (end === 'sign-out' || end === '4001' || end === '401') await signInAs(s, 'm1')
      await s.auth.selectOrganization('o')
      const current = s.auth.session!.sync.channel('A')
      expect(current.timeline, end).toMatchObject({ pending: [] })
      expect(current.composer, end).toMatchObject({ draft: '', topicDraft: '' })
      expect(current.topic('T').composer.draft, end).toBe('')
      // Old adapters may not insert or erase the current Account Session's Topic intent.
      if (end !== 'settled' && end !== 'Channel access lost') {
        current.setTopicDraft('新しいトピック')
        current.topic('T').setDraft('新しい本文')
        old.setTopicDraft('古いトピック')
        oldComposer.setDraft('古い本文')
        await s.auth.selectOrganization('other')
        await s.auth.selectOrganization('o')
        expect(s.auth.session!.sync.channel('A').composer.topicDraft, end).toBe('新しいトピック')
        expect(s.auth.session!.sync.channel('A').topic('T').composer.draft, end).toBe('新しい本文')
      }
      await s.auth.signOut()
    }
  },
)

it('checks a direct-link Organization through the API even when it is absent from the Account membership list', async () => {
  vi.stubGlobal('window', { location: { href: '/o/unknown/c/channel' } })
  try {
    const s = stack({
      restore: vi.fn(async () => ({ screen: 'app' as const, identity: { ...identity('m1'), organizations: [] } })),
      getOrganization: vi.fn(async () => ({ ok: false as const, kind: 'http' as const, status: 404, error: 'organization_unavailable' })),
    })
    await s.auth.load()
    expect(s.deps.getOrganization).toHaveBeenCalledWith('unknown')
    expect(s.auth.organizationStatus).toBe('unavailable')
    expect(s.auth.session).toBeNull()
  } finally { vi.unstubAllGlobals() }
})

it('C10 Organization re-selection restores Topic state and its retained draft', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  const net = await openChannelA(s)
  const original = s.auth.session!
  const topicMessage = { ...record(101), topic_id: 'T' }
  net.event({ type: 'message', kind: 'create', seq: (topicMessage).created_seq, message: topicMessage })
  net.topicMessages['A:T'] = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([topicMessage]).at(-1)?.created_seq ?? 0,  messages: [topicMessage], has_more: false })
  await original.topics('A').loadTopic('T')
  original.sync.channel('A').topic('T').setDraft('Topic draft survives C10')
  net.socket.onClose(4003); await settle()
  expect(s.auth.organizationStatus).toBe('unavailable')
  expect(original.topics('A').state.unavailable).toBe(true)
  expect(await original.sync.channel('A').topic('T').submit('Topic T')).toBe(false)
  await s.auth.selectOrganization('o')
  const recoveredNet = s.nets.at(-1)!
  const olderTopicMessage = { ...record(99), topic_id: 'T' }
  recoveredNet.topicMessages['A:T'] = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([olderTopicMessage, topicMessage]).at(-1)?.created_seq ?? 0,  messages: [olderTopicMessage, topicMessage], has_more: false })
  recoveredNet.pages.A = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100), topicMessage]).at(-1)?.created_seq ?? 0,  messages: [record(100), topicMessage], has_more: false })
  recoveredNet.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
  await settle(); recoveredNet.subscribed('A', 101); await settle()
  const recovered = s.auth.session!
  await recovered.topics('A').loadTopic('T')
  expect(recovered).not.toBe(original)
  expect(s.auth.organizationStatus).toBe('ready')
  expect(recovered.topics('A').state.unavailable).toBe(false)
  expect(recovered.topics('A').state.topic('T').messages).toEqual([olderTopicMessage, topicMessage])
  expect(recovered.topics('A').state.topic('T')).toMatchObject({ initialized: true, loading: false, hasMore: false })
  expect(recovered.topics('A').state.lines.map(l => l.kind === 'message' ? l.message.created_seq : [l.topicId, l.position])).toEqual([100, ['T', 101]])
  expect(recovered.sync.channel('A').topic('T').composer.draft).toBe('Topic draft survives C10')
  recovered.close()
})

import { createAccountSecurity } from './account-security'

it('account settings 403 preserves the live session, while 401 closes it and its drafts', async () => {
  const putPassword = vi.fn(async (): Promise<Result<undefined>> => ({ ok: false, kind: 'http', status: 403, error: 'current_password_incorrect' }))
  const s = stack({ openSecurity: ended => createAccountSecurity(ended, { putPassword, revokeOtherSessions: putPassword }) })
  await signInAs(s, 'owner')
  const session = s.auth.session
  const security = s.auth.security!
  await security.changePassword({ current_password: 'wrong password', new_password: 'new password' })
  expect(s.auth.view.screen).toBe('app')
  expect(s.auth.session).toBe(session)
  expect(s.closes[0]).not.toHaveBeenCalled()
  expect(security.state.error).toBe('incorrect')
  putPassword.mockResolvedValueOnce({ ok: false, kind: 'http', status: 401 })
  await security.revokeOthers({ current_password: 'current password' })
  expect(s.auth.view.screen).toBe('signin')
  expect(s.auth.security).toBeNull()
  expect(s.closes[0]).toHaveBeenCalledOnce()
})

it('an old account settings 401 cannot end a replacement Account session', async () => {
  let finish!: (result: Result<undefined>) => void
  const putPassword = vi.fn(() => new Promise<Result<undefined>>(resolve => { finish = resolve }))
  const s = stack({ openSecurity: ended => createAccountSecurity(ended, { putPassword, revokeOtherSessions: putPassword }) })
  await signInAs(s, 'owner')
  const pending = s.auth.security!.changePassword({ current_password: 'current password', new_password: 'new password' })
  await signInAs(s, 'replacement')
  const replacement = s.auth.session
  finish({ ok: false, kind: 'http', status: 401 })
  await pending
  expect(s.auth.view.screen).toBe('app')
  expect(s.auth.session).toBe(replacement)
  expect(s.closes[1]).not.toHaveBeenCalled()
})

it('Guest Organization selection and reconnect reload Members and stop old selection refreshes', async () => {
  const list = vi.fn<typeof listMembers>(async () => ok({ members: [{ id: 'guest', name: 'ゲスト', role: 'guest' }] }))
  const s = stack({
    getOrganization: async () => ok({ ...member('guest'), member: { id: 'guest', name: 'ゲスト', role: 'guest' } }),
    openMembers: (org, ended, unavailable) => membersAdapter(createMembers(org, ended, unavailable, {
      listMembers: list, lookupAuthors: vi.fn(), changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
    })),
  })
  await signInAs(s, 'guest')
  expect(list).toHaveBeenCalledTimes(0)
  const old = s.nets[0]
  old.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] })); await settle()
  expect(list).toHaveBeenCalledTimes(0)
  s.auth.members!.activate(); await settle()
  expect(list).toHaveBeenCalledTimes(1)
  old.subscribed('A', 0); await settle()
  old.socket.onClose(1011); await settle()
  await vi.advanceTimersByTimeAsync(1_000)
  old.socket.onReady(); await settle()
  expect(list).toHaveBeenCalledTimes(2)
  await s.auth.selectOrganization('o'); await settle()
  expect(list).toHaveBeenCalledTimes(2)
  s.auth.members!.activate(); await settle()
  expect(list).toHaveBeenCalledTimes(3)
  old.event({ type: 'channel_access_lost', channel_id: 'A' }); await settle()
  expect(list).toHaveBeenCalledTimes(3)
  await s.auth.signOut()
})

it('channel_access_lost alone withholds a Guest directory and fences its in-flight response', async () => {
  const self = { id: 'guest', name: 'ゲスト', role: 'guest' as const }
  const peer = { id: 'peer', name: '佐藤', role: 'member' as const }
  const stale = deferred<Result<MemberList>>()
  const list = vi.fn<typeof listMembers>()
    .mockResolvedValueOnce(ok({ members: [self, peer] }))
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue(ok({ members: [self] }))
  const s = stack({
    getOrganization: async () => ok({ ...member('guest'), member: self }),
    openMembers: (org, ended, unavailable) => membersAdapter(createMembers(org, ended, unavailable, {
      listMembers: list, changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
    })),
  }, true)
  try {
    await signInAs(s, 'guest')
    const net = s.nets[0]
    net.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
    await settle()
    net.subscribed('A', 0); await settle()
    const directory = s.auth.members!
    expect(list).toHaveBeenCalledTimes(0)
    await directory.load()
    expect(directory.state.members).toEqual([self, peer])
    const pending = directory.load()
    expect(list).toHaveBeenCalledTimes(2)

    net.event({ type: 'channel_access_lost', channel_id: 'A' })
    await settle()
    expect(s.auth.session?.sync.unavailable).toBe(false)
    expect(directory.state.members, 'on observed Channel access loss').toEqual([])
    stale.resolve(ok({ members: [self, peer] }))
    await pending
    expect(directory.state.members, 'after the pre-loss response').toEqual([])
    expect(list).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(200)
    expect(directory.state.members).toEqual([self])
    expect(list).toHaveBeenCalledTimes(3)
  } finally { await s.auth.signOut() }
})

it('defers the Member directory through startup, initial Channel additions, connect edge, activity_ready and invalidations until activation', async () => {
  const self = { id: 'm1', name: '自分', role: 'member' as const }
  const list = vi.fn<typeof listMembers>(async () => ok({ members: [self] }))
  const lookup = vi.fn<typeof lookupAuthors>(async () => ok({ identities: [{ id: 'other', name: '佐藤', deactivated: false }] }))
  const s = stack({
    getOrganization: async () => ok({ ...member('m1'), member: self }),
    openMembers: (org, ended, unavailable, access) => membersAdapter(createMembers(org, ended, unavailable, {
      listMembers: list, lookupAuthors: lookup, changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
    }, access)),
  }, true)
  try {
    await signInAs(s, 'm1')
    const net = s.nets[0]
    // Connect edge
    net.socket.onReady(); await settle()
    // Initial Channel additions
    net.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
    await settle()
    net.subscribed('A', 0); await settle()
    // activity_ready and later invalidations before activation
    net.socket.onEvent({ type: 'activity_ready' })
    net.socket.onEvent({ type: 'members_changed' })
    net.socket.onEvent({ type: 'channel_access_gained', channel_id: 'B' })
    net.socket.onEvent({ type: 'channel_access_revoked', channel_id: 'B' })
    await vi.advanceTimersByTimeAsync(1_000)
    await settle()
    expect(list).not.toHaveBeenCalled()

    // Scoped author lookup works independently while the directory is still deferred.
    s.auth.members!.authors.watch(['other'])
    await settle()
    expect(lookup).toHaveBeenCalledExactlyOnceWith('o', { ids: ['other'] })
    expect(list).not.toHaveBeenCalled()

    // Activate once; repeated activate() calls do not re-fetch.
    s.auth.members!.activate()
    s.auth.members!.activate()
    await settle()
    expect(list).toHaveBeenCalledTimes(1)

    // Once active, later invalidations reload the directory normally.
    net.socket.onEvent({ type: 'members_changed' })
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    expect(list).toHaveBeenCalledTimes(2)
  } finally { await s.auth.signOut() }
})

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

it('sign-out, expiry, 401, Account replacement and Organization switch clear the Message body formatting cache (#628)', async () => {
  const body = '**cached secret** https://example.com'
  for (const event of ['sign-out', 'expiry', '401', 'Account replacement', 'Organization switch'] as const) {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    const before = tokenizeMessageBody(body)
    expect(tokenizeMessageBody(body)).toBe(before)

    if (event === 'sign-out') {
      expect(await s.auth.signOut()).toBe(true)
    } else if (event === 'expiry') {
      net.socket.onClose(4001)
    } else if (event === '401') {
      void s.auth.session!.sync.channel('A').send('401')
      await settle()
      net.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    } else if (event === 'Account replacement') {
      await signInAs(s, 'm2')
    } else {
      await s.auth.selectOrganization('other')
    }
    await settle()

    expect(tokenizeMessageBody(body), event).not.toBe(before)
    if (s.auth.view.screen === 'app') await s.auth.signOut()
  }
})

it('hides Invite, Role and deactivation Capabilities during routine Channel creation revalidation', async () => {
  const s = stack()
  await signInAs(s, 'owner')
  try {
    expect(s.auth.organization?.organization.capabilities).toMatchObject({
      can_invite: { allowed: true }, can_manage_roles: { allowed: true }, can_deactivate_members: { allowed: true },
    })
    s.nets[0].socket.onEvent({ type: 'activity_ready' })
    expect(s.auth.session?.channels.creationAccess).toBe('revalidating')
    expect(s.auth.organization?.organization.capabilities).toMatchObject({
      can_invite: { allowed: false }, can_manage_roles: { allowed: false }, can_deactivate_members: { allowed: false },
    })
  } finally { await s.auth.signOut() }
})

it.each(['Organization switch', 'Account replacement'] as const)('cancels a held Channel creation on %s', async replacement => {
  const s = stack()
  await signInAs(s, 'owner')
  try {
    const [old] = s.sessions
    const [net] = s.nets
    net.socket.onEvent({ type: 'activity_ready' })
    expect(old.channelCreation.get()).toBe('revalidating')
    const submission = s.auth.session!.channels.create('retired', 'private')
    if (replacement === 'Organization switch') await s.auth.selectOrganization('other')
    else await signInAs(s, 'another')
    expect(await submission).toBe(false)
    expect(net.creates).toHaveLength(0)
    expect(s.auth.session?.channels.creationAccess).toBe('allowed')
  } finally { await s.auth.signOut() }
})
