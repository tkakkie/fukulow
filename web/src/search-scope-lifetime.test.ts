import { afterEach, expect, it, vi } from 'vitest'
import * as api from './api'
import { fakeNetwork, ok, settle } from './adapter-test-helpers.svelte'
import { signInAs, stack } from './auth-test-helpers'
import type { SearchConversation } from './search'
import { makeSearchHit } from './search-test-helpers'
import { createSession } from './session'
import { deferred } from './unread-test-helpers'
import { openWorkspaceSearch } from './workspace-lifetimes'

const channel = { id: 'A', kind: 'channel' } as const
const dm = { id: 'D', kind: 'dm' } as const
const answer = (id: string, kind: SearchConversation['kind'] = 'channel') =>
  ok({ hits: [makeSearchHit(1, { channel_id: id }, kind)], next_cursor: 'more' })
const membershipLost = { ok: false, kind: 'http', status: 404, error: 'organization_unavailable' } as const

afterEach(() => { vi.restoreAllMocks() })

function open(organizationId = 'org', accountSignal?: AbortSignal, onEnded = vi.fn()) {
  const net = fakeNetwork()
  const session = createSession({ ...net.options(), selfId: 'me', organizationId, accountSignal, onEnded })
  const lifetime = { organizationId, session, source: session.searchSource }
  const workspace = openWorkspaceSearch(lifetime, {
    onOpenResult: () => false,
    onAnnounce: vi.fn(),
    onChannelRevoked: session.onChannelRevoked,
  })
  return {
    session, lifetime, workspace, onEnded, search: workspace.read(lifetime)!,
    close() { workspace.dispose(); session.close() },
  }
}

it.each(['revocation', 'Channel unavailable'] as const)('clears a scoped search when %s is observed in flight', async reason => {
  const late = deferred<api.Result<api.SearchPage>>()
  const transport = vi.spyOn(api, 'searchMessages').mockResolvedValueOnce(answer(channel.id)).mockReturnValueOnce(late.promise)
  const c = open()
  try {
    await settle()
    c.search.setConversation(channel)
    c.search.selectScope(true)
    await c.search.submit('shared term')
    expect(c.search.get()).toMatchObject({ status: 'results', nextCursor: 'more' })
    const pending = c.search.loadMore()

    if (reason === 'revocation') c.session.sync.channelAccess.revoke(channel.id)
    else await c.session.sync.channelUnavailable(channel.id)

    expect(c.search.get()).toMatchObject({ scope: channel, status: 'channel-unavailable', items: [], nextCursor: null })
    expect(transport.mock.calls[1][3]?.aborted).toBe(true)
    late.resolve(answer(channel.id))
    await pending
    await settle()
    await c.search.loadMore()
    await c.search.retry()
    await c.search.submit()
    expect(c.search.get()).toMatchObject({ scope: channel, status: 'channel-unavailable', items: [], nextCursor: null })
    expect(transport).toHaveBeenCalledTimes(2)
  } finally { c.close() }
})

it.each([
  ['Organization denied despite a matching Channel ID', channel],
  ['caller Membership deactivated', channel],
  ['caller Membership revision stale after reactivation', channel],
  ['DM caller deactivated while the peer retains access', dm],
] as const)('ends scoped reads for %s through Organization unavailability', async (_case, conversation) => {
  const transport = vi.spyOn(api, 'searchMessages').mockResolvedValueOnce(answer(conversation.id, conversation.kind))
    .mockResolvedValueOnce(membershipLost)
  const c = open()
  try {
    await settle()
    c.search.setConversation(conversation)
    c.search.selectScope(true)
    await c.search.submit('shared term')
    expect(c.search.get()).toMatchObject({ status: 'results', nextCursor: 'more' })
    await c.search.loadMore()
    await settle()
    expect(c.session.sync.get().organization).toBe('unavailable')
    expect(c.onEnded).not.toHaveBeenCalled()
    expect(c.search.get()).toMatchObject({ open: false, items: [], nextCursor: null, retryable: false })
    await c.search.retry()
    await c.search.loadMore()
    await c.search.submit('shared term')
    expect(transport).toHaveBeenCalledTimes(2)
  } finally { c.close() }
})

it('clears a scoped search when Membership loss is observed before its continuation settles', async () => {
  const late = deferred<api.Result<api.SearchPage>>()
  const transport = vi.spyOn(api, 'searchMessages').mockResolvedValueOnce(answer(channel.id)).mockReturnValueOnce(late.promise)
  const c = open()
  try {
    await settle()
    c.search.setConversation(channel)
    c.search.selectScope(true)
    await c.search.submit('shared term')
    const pending = c.search.loadMore()
    await c.session.sync.unavailable()
    expect(transport.mock.calls[1][3]?.aborted).toBe(true)
    late.resolve(answer(channel.id))
    await pending
    await settle()
    expect(c.search.get()).toMatchObject({ open: false, items: [], nextCursor: null })
    await c.search.submit('shared term')
    expect(transport).toHaveBeenCalledTimes(2)
  } finally { c.close() }
})

it.each([
  ['a successful continuation', answer(channel.id)],
  ['Organization unavailability', membershipLost],
] as const)('fences %s from an Organization superseded by a switch', async (_case, response) => {
  const late = deferred<api.Result<api.SearchPage>>()
  const transport = vi.spyOn(api, 'searchMessages').mockResolvedValueOnce(answer(channel.id))
    .mockReturnValueOnce(late.promise).mockResolvedValueOnce(answer(channel.id))
  const first = open('first')
  const next = open('next')
  try {
    await settle()
    first.search.setConversation(channel)
    first.search.selectScope(true)
    await first.search.submit('shared term')
    const pending = first.search.loadMore()
    expect(first.workspace.read(next.lifetime)).toBeUndefined()
    first.close()
    expect(transport.mock.calls[1][3]?.aborted).toBe(true)

    next.search.setConversation(channel)
    expect(next.search.get()).toMatchObject({ scope: null, items: [], nextCursor: null })
    await next.search.submit('shared term')
    const current = next.search.get()
    late.resolve(response)
    await pending
    await settle()
    expect(next.search.get()).toBe(current)
    expect(next.session.sync.get().organization).toBe('available')
    expect(transport.mock.calls.map(([org, query]) => [org, query])).toEqual([
      ['first', { q: 'shared term', channel_id: channel.id }],
      ['first', { q: 'shared term', channel_id: channel.id, cursor: 'more' }],
      ['next', { q: 'shared term' }],
    ])
  } finally { first.close(); next.close() }
})

it.each([
  ['current Session after a scope change', false],
  ['replaced Session', true],
] as const)('handles a late Search 401 for the %s', async (_case, replaced) => {
  const account = new AbortController()
  const late = deferred<api.Result<api.SearchPage>>()
  const transport = vi.spyOn(api, 'searchMessages').mockReturnValueOnce(late.promise)
  const c = open('org', account.signal)
  try {
    await settle()
    c.search.setConversation(channel)
    c.search.selectScope(true)
    const pending = c.search.submit('shared term')
    c.search.selectScope(false)
    expect(transport.mock.calls[0][3]?.aborted).toBe(true)
    if (replaced) account.abort()

    late.resolve({ ok: false, kind: 'http', status: 401 })
    await pending
    await settle()
    expect(c.onEnded).toHaveBeenCalledTimes(replaced ? 0 : 1)
    expect(c.search.get()).toMatchObject({ scope: null, status: 'idle', items: [], nextCursor: null })
  } finally { c.close() }
})

it.each([
  ['same Account Session', false],
  ['replaced Account Session', true],
] as const)('handles a late Search 401 after switching Organizations for the %s', async (_case, replaced) => {
  const late = deferred<api.Result<api.SearchPage>>()
  vi.spyOn(api, 'searchMessages').mockReturnValueOnce(late.promise)
  const s = stack()
  const { auth, sessions } = s
  await signInAs(s, 'first')
  try {
    const pending = sessions[0].searchSource.search({ q: 'shared term', channel_id: channel.id })
    await auth.selectOrganization('other')
    if (replaced) await signInAs(s, 'next')
    expect(auth.view.screen).toBe('app')

    late.resolve({ ok: false, kind: 'http', status: 401 })
    await pending
    expect(auth.view.screen).toBe(replaced ? 'app' : 'signin')
  } finally { await auth.signOut() }
})
