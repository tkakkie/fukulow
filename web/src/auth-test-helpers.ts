import { expect, vi } from 'vitest'
import { createAuth, type AuthDeps, type SessionModel } from './auth.svelte'
import { channelsAdapter } from './channels.svelte'
import { createSession } from './session'
import { watchMemberAccess } from './members'
import { listReplyChain } from './api'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import type { DraftStore } from './drafts'
import { channel, fakeNetwork, ok, record, settle, type FakeNetwork } from './adapter-test-helpers.svelte'

export const member = (id: string) => ({
  member: { id, name: id, role: 'owner' as const },
  organization: { organization_id: 'o', name: 'Org', capabilities: { can_invite: { allowed: true }, can_deactivate_members: { allowed: true }, can_manage_roles: { allowed: true }, can_create_channels: { allowed: true } } },
})

export const identity = (id: string) => ({ account: { id, email: `${id}@example.com` }, organizations: [{ organization_id: 'o', name: 'Org', capabilities: { can_invite: { allowed: true }, can_deactivate_members: { allowed: true }, can_manage_roles: { allowed: true }, can_create_channels: { allowed: true } } }] })

/** Real controllers on fake transports; each opened session gets its own network, like a real page would. */
export function stack(over: Partial<AuthDeps> = {}, holdMemberLists = false, replyFetch?: typeof fetch) {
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
export type Stack = ReturnType<typeof stack>

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

export async function signInAs(s: Stack, id: string) {
  expect(await s.auth.submitSignIn(`${id}@example.com`, 'pw')).toBe(true)
  await settle()
}

/** Opens Channel A with one history Message and confirms the subscription on the newest session. */
export async function openChannelA(s: Stack, hasOlder = false) {
  const net = s.nets.at(-1)!
  net.pages.A = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0, observed_seq: ([record(100)]).at(-1)?.created_seq ?? 0, messages: [record(100)], has_more: hasOlder })
  net.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
  await settle()
  net.subscribed('A', 100)
  await settle()
  return net
}
