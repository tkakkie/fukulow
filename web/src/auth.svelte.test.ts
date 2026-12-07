import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountSecurity } from './account-security'
import type { AuthDeps } from './auth.svelte'
import { tokenizeMessageBody } from './message-format'
import { createInviteAcceptance } from './invite-acceptance'
import { inviteAcceptanceAdapter } from './invite-acceptance.svelte'
import { createMembers } from './members'
import { membersAdapter } from './members.svelte'
import type { lookupAuthors, listMembers, Result } from './api'
import { channel, mount, ok, record, sentBy, settle } from './adapter-test-helpers.svelte'
import { type AuthState } from './auth'
import { replyPage } from './topic-test-helpers'
import { deferred, identity, member, openChannelA, signInAs, stack } from './auth-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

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
      return Response.json(replyPage({ history_generation: anchor.history_generation, root_id: anchor.id, as_of_seq: 100, observed_seq: 100, messages: [anchor], has_more: false }))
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
    ? replyPage({ history_generation: anchor.history_generation, root_id: anchor.id, as_of_seq: 101, observed_seq: 101, messages: [anchor, oldReply], has_more: false })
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

    second.pages.A = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(500)]).at(-1)?.created_seq ?? 0, observed_seq: ([record(500)]).at(-1)?.created_seq ?? 0,  messages: [record(500)], has_more: false })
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
