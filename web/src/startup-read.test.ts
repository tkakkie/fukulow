import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { supersededRead } from './activity-target'
import { CHANNEL_READ_ID_HEADER, TIMELINE_READ_ATTEMPT_HEADER, TIMELINE_READ_ID_HEADER, TIMELINE_READ_REASON_HEADER,
  getInitialTimeline, type ChannelList, type InitialTimelineResponse, type Result, type TimelinePage } from './api'
import { channel, ok } from './adapter-test-helpers.svelte'
import type { StartupResponse } from './api-schema'
import { startInitialSelection } from './startup-read'
import { deferred } from './topic-test-helpers'
import { flush } from './sync-test-helpers'

const generation = '00000000-0000-4000-8000-000000000515'
const list: ChannelList = { history_generation: generation, channels: [] }
const page: TimelinePage = { history_generation: generation, as_of_seq: 7, observed_seq: 7, items: [], has_more: false, authors: { identities: [] } }
const success = { ok: true, data: { channel_list: list, timeline: null } } as const
const listed = { ...channel('c'), history_generation: generation, as_of_seq: 7, read_seq: 7,
  unread_count: 0, main_unread_count: 0, mention_unread_count: 0, main_mention_unread_count: 0 }
const withRows = (...channels: ChannelList['channels']) => ok<StartupResponse>({ channel_list: { ...list, channels }, timeline: null })
const timeline = { ok: true, data: { timeline: {
  channel_id: 'c', channel: { name: 'General', kind: 'channel', archived: false }, page, authors: page.authors, read_seq: page.as_of_seq,
} } } as const
const network = { ok: false, kind: 'network' } as const

function startup(channelId: string | null = 'c', load?: typeof getInitialTimeline) {
  const membership = deferred<boolean>()
  const channels = deferred<Result<StartupResponse>>()
  const firstTimeline = deferred<Result<InitialTimelineResponse>>()
  const loadStartup = vi.fn(() => channels.promise)
  const loadInitialTimeline = vi.fn<typeof getInitialTimeline>(load ?? (() => firstTimeline.promise))
  const loadChannels = vi.fn(async (): Promise<Result<ChannelList>> => ({ ok: true, data: list }))
  const loadTimeline = vi.fn(async (): Promise<Result<TimelinePage>> => ({ ok: true, data: page }))
  const onEnded = vi.fn()
  const onUnavailableBeforeSession = vi.fn()
  const account = new AbortController()
  const selection = startInitialSelection({
    organizationId: 'o',
    route: () => ({ organizationId: 'o', channelId, topicId: null, panel: null }),
    accountSignal: account.signal,
    membershipConfirmed: membership.promise,
    loadStartup, loadInitialTimeline, loadChannels, loadTimeline, onEnded, onUnavailableBeforeSession,
  })
  return { selection, membership, channels, firstTimeline, loadStartup, loadInitialTimeline, loadChannels, loadTimeline, onEnded, onUnavailableBeforeSession, account }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('keeps the Channel list private until Membership confirms', async () => {
  const s = startup()
  try {
    const accepted = vi.fn()
    void s.selection.initialChannels?.then(accepted)
    s.channels.resolve(success)
    s.firstTimeline.resolve(timeline)
    await flush()
    expect(accepted).not.toHaveBeenCalled()
    expect(s.loadChannels).not.toHaveBeenCalled()
    expect(s.loadTimeline).not.toHaveBeenCalled()
    s.membership.resolve(true)
    expect(await s.selection.initialChannels).toEqual({ ok: true, data: list })
  } finally { s.selection.close() }
})

it.each(['failure', 'deadline'] as const)('uses the bounded Channel-list fallback after genuine L %s', async failure => {
  const s = startup()
  try {
    s.membership.resolve(true)
    if (failure === 'failure') s.channels.resolve(network)
    else await vi.advanceTimersByTimeAsync(10_000)
    expect(await s.selection.initialChannels).toEqual({ ok: true, data: list })
    expect(s.loadChannels).toHaveBeenCalledExactlyOnceWith('o', expect.any(AbortSignal), true)
  } finally { s.selection.close() }
})

it('supersedes a still-pending L at the socket gate without starting the fallback', async () => {
  const s = startup()
  try {
    s.membership.resolve(true)
    s.firstTimeline.resolve(timeline)
    await s.selection.waitForTimeline?.()
    const stage = s.selection.stage()
    const opened = vi.fn()
    void stage.connectGate?.then(opened)
    await vi.advanceTimersByTimeAsync(999)
    expect(opened).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(opened).toHaveBeenCalledOnce()
    expect(await s.selection.initialChannels).toBe(supersededRead)
    expect(vi.mocked(s.loadStartup).mock.calls).toHaveLength(1)
    s.channels.resolve(success)
    await flush()
    expect(await s.selection.initialChannels).toBe(supersededRead)
    expect(s.loadChannels).not.toHaveBeenCalled()
  } finally { s.selection.close() }
})

it.each([null, 'c'])('handles a Timeline deadline independently of L for route %s', async channelId => {
  const s = startup(channelId)
  try {
    s.membership.resolve(true)
    s.channels.resolve(success)
    await vi.advanceTimersByTimeAsync(10_000)
    await s.selection.waitForTimeline?.()
    const stage = s.selection.stage()
    expect(stage.staged?.selectedId).toBe(channelId)
    expect(s.loadTimeline).toHaveBeenCalledTimes(channelId ? 1 : 0)
    if (channelId) expect(await stage.initialTimeline?.take(channelId)?.result).toEqual({ ok: true, data: page })
  } finally { s.selection.close() }
})

it('observes late 401s from both reads after closing an Organization selection', async () => {
  const s = startup()
  await flush()
  s.selection.close()
  const ended = { ok: false, kind: 'http', status: 401 } as const
  s.channels.resolve(ended)
  s.firstTimeline.resolve(ended)
  await flush()
  expect(s.onEnded).toHaveBeenCalledTimes(2)
  expect(s.loadChannels).not.toHaveBeenCalled()
  expect(s.loadTimeline).not.toHaveBeenCalled()
})

it.each([null, 'c'])('cancels the armed grace at Fetch headers while JSON is stalled on route %s', async route => {
  const headers = deferred<Response>()
  const body = deferred<InitialTimelineResponse>()
  const fetch = vi.fn<typeof globalThis.fetch>(() => headers.promise)
  const readBody = vi.fn(() => body.promise)
  const s = startup(route, (org, query, _fetch, signal, options) => getInitialTimeline(org, query, fetch, signal, options))
  try {
    s.membership.resolve(true)
    s.channels.resolve(withRows(listed))
    const finished = vi.fn()
    void s.selection.waitForTimeline?.().then(finished)
    await vi.advanceTimersByTimeAsync(249)
    expect(s.loadInitialTimeline).toHaveBeenCalledOnce()
    expect(finished).not.toHaveBeenCalled()
    const response = new Response()
    vi.spyOn(response, 'json').mockImplementation(readBody)
    headers.resolve(response)
    await vi.advanceTimersByTimeAsync(251)
    expect(readBody).toHaveBeenCalledOnce()
    expect(finished).not.toHaveBeenCalled()
    expect(s.loadInitialTimeline).toHaveBeenCalledOnce()
    const request = new Headers(fetch.mock.calls[0][1]?.headers)
    expect(request.get(CHANNEL_READ_ID_HEADER)).toBeNull()
    expect(request.get(TIMELINE_READ_ID_HEADER)).toMatch(/^tl-/)
    expect(request.get(TIMELINE_READ_ATTEMPT_HEADER)).toBe('1')
    expect(request.get(TIMELINE_READ_REASON_HEADER)).toBe('initial')
    body.resolve(timeline.data)
    await s.selection.waitForTimeline?.()
    expect(s.selection.stage().staged?.selectedId).toBe('c')
    expect(s.loadTimeline).not.toHaveBeenCalled()
  } finally { s.selection.close() }
})

it.each([
  { scenario: 'missing L', route: 'c', result: undefined },
  { scenario: 'failed L', route: 'c', result: network },
  { scenario: 'empty L', route: null, result: success },
  { scenario: 'unlisted Channel', route: 'x', result: withRows(listed) },
  { scenario: 'archived Channel', route: 'c', result: withRows({ ...listed, archived: true }) },
  { scenario: 'DM', route: 'c', result: withRows({ ...listed, kind: 'dm' } as unknown as typeof listed) },
])('skips the grace fallback for $scenario', async ({ route, result }) => {
  const s = startup(route)
  try {
    s.membership.resolve(true)
    if (result) s.channels.resolve(result)
    const pending = s.selection.waitForTimeline?.()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(s.loadInitialTimeline).toHaveBeenCalledOnce()
    s.firstTimeline.resolve(network)
    await pending
  } finally { s.selection.close() }
})

it('shares the second slot with a generation reread that fails', async () => {
  const second = deferred<Result<InitialTimelineResponse>>()
  const s = startup()
  s.loadInitialTimeline.mockReturnValueOnce(s.firstTimeline.promise).mockReturnValueOnce(second.promise)
  try {
    s.membership.resolve(true)
    s.channels.resolve(ok({ channel_list: { history_generation: 'new', channels: [listed] }, timeline: null }))
    s.firstTimeline.resolve(timeline)
    await flush()
    const pending = s.selection.waitForTimeline?.()
    await vi.advanceTimersByTimeAsync(250)
    expect(s.loadInitialTimeline).toHaveBeenCalledTimes(2)
    expect(s.loadInitialTimeline.mock.calls[1][1]).toEqual({ channel_id: 'c', history_generation: 'new' })
    expect(s.loadInitialTimeline.mock.calls[1][4]?.request.reason).toBe('generation-mismatch')
    second.resolve(network)
    await pending
    const staged = s.selection.stage()
    expect(staged.initialTimeline).toBeUndefined()
    expect(staged.staged?.ordinaryBootstrap()).toMatchObject({ endpoint: 'timeline', attempt: 3 })
    expect(s.loadTimeline).not.toHaveBeenCalled()
  } finally { s.selection.close() }
})

it('uses the first active ordinary row on the root route even when archived and DM rows come first', async () => {
  const missing = deferred<Result<InitialTimelineResponse>>()
  const s = startup(null)
  s.loadInitialTimeline.mockReturnValueOnce(s.firstTimeline.promise).mockReturnValueOnce(missing.promise)
  try {
    s.membership.resolve(true)
    s.channels.resolve(withRows({ ...listed, id: 'archived', archived: true },
      { ...listed, id: 'dm', kind: 'dm' } as unknown as typeof listed, listed, { ...listed, id: 'later' }))
    const pending = s.selection.waitForTimeline?.()
    await vi.advanceTimersByTimeAsync(250)
    expect(s.loadInitialTimeline.mock.calls[1][1]).toEqual({ channel_id: 'c', history_generation: generation })
    missing.resolve(timeline)
    await pending
    expect(s.selection.stage().staged?.selectedId).toBe('c')
  } finally { s.selection.close() }
})
