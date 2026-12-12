import { expect, it, vi } from 'vitest'
import { searchMessages, type SearchPage } from './api'
import { createSearchController, type SearchConversation } from './search'
import { createDefaultSearchSource } from './search-source'
import { makeSearchHit } from './search-test-helpers'
import { deferred } from './unread-test-helpers'

const channel: SearchConversation = { id: 'ch-1', kind: 'channel' }
const dm: SearchConversation = { id: 'dm-1', kind: 'dm' }
const hit = makeSearchHit(1)

function page(hits: SearchPage['hits'], next_cursor: string | null = null) {
  return Response.json({ hits, next_cursor } satisfies SearchPage)
}

function open(conversation = channel) {
  const transport = vi.fn<typeof fetch>()
  const source = createDefaultSearchSource('org', {
    searchApi: (org, query, _fetch, signal) => searchMessages(org, query, transport, signal),
  })
  const search = createSearchController({ source })
  search.setConversation(conversation)
  return {
    search,
    transport,
    params: () => transport.mock.calls.map(([url]) => Object.fromEntries(new URL(String(url), 'http://localhost').searchParams)),
  }
}

it('keeps the submitted keyword and Channel across an empty continuation and a page retry', async () => {
  const { search, transport, params } = open()
  transport.mockResolvedValueOnce(page([hit], 'first'))
    .mockResolvedValueOnce(page([], 'second'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page([makeSearchHit(2)]))

  expect(search.get().scope).toBeNull()
  search.selectScope(true)
  expect(transport).not.toHaveBeenCalled()
  await search.submit('  shared term  ')
  expect(search.get()).toMatchObject({ items: [hit], nextCursor: 'first' })

  search.setInput('edited but unsubmitted')
  await search.loadMore()
  expect(search.get()).toMatchObject({ status: 'results', items: [hit], nextCursor: 'second' })
  await search.loadMore()
  expect(search.get()).toMatchObject({ retryable: true, loadMoreError: 'error', nextCursor: 'second' })
  await search.retry()
  expect(search.get()).toMatchObject({ items: [hit, makeSearchHit(2)], nextCursor: null, input: 'edited but unsubmitted' })
  expect(params()).toEqual([
    { q: 'shared term', channel_id: channel.id },
    { q: 'shared term', channel_id: channel.id, cursor: 'first' },
    { q: 'shared term', channel_id: channel.id, cursor: 'second' },
    { q: 'shared term', channel_id: channel.id, cursor: 'second' },
  ])
})

it.each([
  ['successful continuation', () => page([hit], 'stale')],
  ['Channel denial', () => Response.json({ error: 'channel not found' }, { status: 404 })],
] as const)('clears results and fences a late scoped %s when the selected scope changes', async (_case, reply) => {
  const { search, transport, params } = open()
  const late = deferred<Response>()
  const organizationHit = makeSearchHit(2, { channel_id: 'another-channel' })
  transport.mockResolvedValueOnce(page([hit], 'more')).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(page([organizationHit]))
  search.selectScope(true)
  await search.submit('shared term')
  const loading = search.loadMore()

  search.selectScope(false)
  expect(transport.mock.calls[1][1]?.signal?.aborted).toBe(true)
  expect(search.get()).toMatchObject({ status: 'idle', scope: null, items: [], nextCursor: null })
  await search.loadMore()
  await search.retry()
  expect(transport).toHaveBeenCalledTimes(2)

  await search.submit()
  late.resolve(reply())
  await loading
  expect(search.get()).toMatchObject({ items: [organizationHit], nextCursor: null })
  expect(params().at(-1)).toEqual({ q: 'shared term' })
})

it('updates a selected conversation scope on navigation without submitting it or widening it', async () => {
  const { search, transport, params } = open()
  const dmHit = makeSearchHit(2, { channel_id: dm.id }, 'dm')
  transport.mockResolvedValueOnce(page([hit], 'more')).mockResolvedValueOnce(page([dmHit]))
  search.selectScope(true)
  await search.submit('shared term')

  search.setConversation(null)
  await search.submit()
  expect(search.get()).toMatchObject({ status: 'channel-unavailable', scope: channel, items: [], nextCursor: null })
  search.setConversation(dm)
  expect(search.get()).toMatchObject({ status: 'idle', scope: dm })
  expect(transport).toHaveBeenCalledOnce()

  await search.submit()
  expect(search.get().items).toEqual([dmHit])
  expect(params().at(-1)).toEqual({ q: 'shared term', channel_id: dm.id })
})

it.each([
  ['private Channel, non-member Member', channel],
  ['private Channel, non-member Owner', channel],
  ['private Channel, non-member Admin', channel],
  ['private Channel, non-member Guest', channel],
  ['public Channel, Guest without a grant', channel],
  ['DM, non-participant Owner', dm],
  ['DM, participant with a lapsed caller grant', dm],
  ['unknown Channel, Member', { ...channel, id: 'unknown' }],
  ['unknown Channel, Owner', { ...channel, id: 'unknown' }],
  ['unknown Channel, Admin', { ...channel, id: 'unknown' }],
  ['unknown Channel, Guest', { ...channel, id: 'unknown' }],
  ['Channel ID belonging to another Organization', { ...channel, id: 'foreign' }],
  ['private Channel grant revoked between pages', channel],
] as const)('maps the scoped denial for %s to the same unavailable state', async (_case, conversation) => {
  const { search, transport, params } = open(conversation)
  transport.mockResolvedValueOnce(page([makeSearchHit(1, { channel_id: conversation.id }, conversation.kind)], 'more'))
    .mockResolvedValueOnce(Response.json({ error: 'channel not found' }, { status: 404 }))
  search.selectScope(true)
  await search.submit('shared term')
  expect(search.get().items).toHaveLength(1)

  await search.loadMore()
  expect(search.get()).toMatchObject({
    open: true, scope: conversation, status: 'channel-unavailable', items: [], submittedQuery: '',
    nextCursor: null, loadMoreError: null, retryable: false,
  })
  expect(params()).toEqual([
    { q: 'shared term', channel_id: conversation.id },
    { q: 'shared term', channel_id: conversation.id, cursor: 'more' },
  ])
})

it.each([
  'private Channel omitted for a non-member Member',
  'private Channel omitted for a non-member Owner',
  'private Channel omitted for a non-member Admin',
  'private Channel omitted for a non-member Guest',
  'public Channel omitted for an ungranted Guest',
  'DM omitted for a non-participant',
  'DM omitted after caller grant lapses',
  'public Channel omitted after demotion to Guest',
  'Guest has no readable scope',
])('accepts the server’s empty Organization page for %s', async () => {
  const { search, transport, params } = open()
  transport.mockResolvedValueOnce(page([hit], 'old')).mockResolvedValueOnce(page([]))
  await search.submit('shared term')
  expect(search.get().nextCursor).toBe('old')
  await search.submit()
  expect(search.get()).toMatchObject({ scope: null, status: 'empty', items: [], nextCursor: null })
  await search.loadMore()
  expect(params()).toEqual([{ q: 'shared term' }, { q: 'shared term' }])
})

it.each([
  'foreign Organization with the same Channel ID',
  'private Channel or deleted Message filtered during body fetch',
  'non-member private Channel excluded from driving terms',
  'another pair’s DM excluded from driving terms',
  'foreign terms excluded at the same Channel ID',
])('uses the authorized hits returned for %s', async () => {
  const { search, transport, params } = open()
  const visible = makeSearchHit(2, { channel_id: 'readable' })
  transport.mockResolvedValueOnce(page([hit], 'previous')).mockResolvedValueOnce(page([visible]))
  await search.submit('shared term')
  await search.submit('updated term')
  expect(search.get()).toMatchObject({ status: 'results', items: [visible], nextCursor: null })
  expect(params()).toEqual([{ q: 'shared term' }, { q: 'updated term' }])
})

it('requires an explicit Organization selection and submit after a first-page scoped refusal', async () => {
  const { search, transport, params } = open()
  transport.mockResolvedValueOnce(Response.json({ error: 'channel not found' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ error: 'channel not found' }, { status: 403 }))
    .mockResolvedValueOnce(page([makeSearchHit(2, { channel_id: 'another-channel' })]))
  search.selectScope(true)
  await search.submit('shared term')
  expect(search.get()).toMatchObject({ scope: channel, status: 'channel-unavailable', nextCursor: null })
  await search.retry()
  await search.loadMore()
  search.close()
  expect(transport).toHaveBeenCalledOnce()

  await search.submit()
  expect(search.get().status).toBe('channel-unavailable')
  search.selectScope(false)
  expect(transport).toHaveBeenCalledTimes(2)
  await search.submit()
  expect(params()).toEqual([
    { q: 'shared term', channel_id: channel.id },
    { q: 'shared term', channel_id: channel.id },
    { q: 'shared term' },
  ])
  expect(search.get().items[0].message.channel_id).toBe('another-channel')
})

it.each([
  'cursor for another Member',
  'cursor for another keyword',
  'cursor for another filter',
  'malformed cursor',
  'unauthenticated cursor with valid hex',
])('restarts the same submitted scope after invalid_cursor for %s', async () => {
  const { search, transport, params } = open()
  transport.mockResolvedValueOnce(page([hit], 'refused-cursor'))
    .mockResolvedValueOnce(Response.json({ error: 'invalid_cursor' }, { status: 400 }))
    .mockResolvedValueOnce(page([hit]))
  search.selectScope(true)
  await search.submit('shared term')
  await search.loadMore()
  expect(search.get()).toMatchObject({ items: [hit], nextCursor: null, loadMoreError: 'invalid_cursor', retryable: true })
  search.setInput('unsubmitted edit')
  await search.retry()
  expect(params()).toEqual([
    { q: 'shared term', channel_id: channel.id },
    { q: 'shared term', channel_id: channel.id, cursor: 'refused-cursor' },
    { q: 'shared term', channel_id: channel.id },
  ])
})
