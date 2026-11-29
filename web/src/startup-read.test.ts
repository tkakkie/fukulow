import { expect, it, vi } from 'vitest'
import type { ChannelList, Result, StartupResponse, TimelinePage } from './api'
import { startInitialSelection } from './initial-timeline'
import { deferred } from './topic-test-helpers'

const channel = 'c'
const history_generation = 'generation'
const list: ChannelList = { history_generation, channels: [] }
const page: TimelinePage = { history_generation, as_of_seq: 7, items: [], has_more: false }
const identities = [{ id: 'former-member', name: 'Author', deactivated: true }]

function start(loadStartup: () => Promise<Result<StartupResponse>>) {
  const loadChannels = vi.fn(async (): Promise<Result<ChannelList>> => ({ ok: true, data: list }))
  const load = vi.fn(async (): Promise<Result<TimelinePage>> => ({ ok: true, data: page }))
  const onEnded = vi.fn()
  const onUnavailableBeforeSession = vi.fn()
  const onAuthors = vi.fn()
  const selection = startInitialSelection({
    organizationId: 'o',
    route: () => ({ organizationId: 'o', channelId: channel, topicId: null, panel: null }),
    accountSignal: new AbortController().signal,
    load, loadStartup, loadChannels, onEnded, onUnavailableBeforeSession, onAuthors,
  })
  return { ...selection, get unavailable() { return selection.unavailable }, load, loadChannels, onEnded, onUnavailableBeforeSession, onAuthors }
}

it('falls back to the individual startup reads', async () => {
  const s = start(async () => ({ ok: false, kind: 'network' }))
  try {
    const candidate = s.initialTimeline?.take(channel)
    expect(await s.initialChannels).toEqual({ ok: true, data: list })
    expect(await candidate?.result).toEqual({ ok: true, data: page })
    expect(s.loadChannels).toHaveBeenCalledExactlyOnceWith('o', expect.any(AbortSignal))
    expect(s.load).toHaveBeenCalledExactlyOnceWith('o', 'c', { history_generation: undefined }, undefined, expect.any(AbortSignal))
    candidate?.accept?.(page)
    expect(s.onAuthors).not.toHaveBeenCalled()
  } finally { s.close() }
})

it('seeds authors only when the matching startup page is accepted', async () => {
  const s = start(async () => ({ ok: true, data: { channel_list: list, timeline: { channel_id: channel, page, authors: { identities } } } }))
  try {
    const candidate = s.initialTimeline?.take(channel)
    expect(await s.initialChannels).toEqual({ ok: true, data: list })
    expect(await candidate?.result).toEqual({ ok: true, data: page })
    expect(s.onAuthors).not.toHaveBeenCalled()
    candidate?.accept?.(page)
    expect(s.onAuthors).toHaveBeenCalledExactlyOnceWith(identities)
    expect(s.load).not.toHaveBeenCalled()
    expect(s.loadChannels).not.toHaveBeenCalled()
  } finally { s.close() }
})

it('falls back when startup Channel list and Timeline generations differ', async () => {
  const startupList = { ...list, history_generation: 'old-generation' }
  const startupPage = { ...page, as_of_seq: 1 }
  const s = start(async () => ({
    ok: true,
    data: { channel_list: startupList, timeline: { channel_id: channel, page: startupPage, authors: { identities } } },
  }))
  try {
    const candidate = s.initialTimeline?.take(channel)
    expect(await s.initialChannels).toEqual({ ok: true, data: list })
    const result = await candidate?.result
    expect(result).toEqual({ ok: true, data: page })
    if (result?.ok) candidate?.accept?.(result.data)
    expect(s.loadChannels).toHaveBeenCalledExactlyOnceWith('o', expect.any(AbortSignal))
    expect(s.load).toHaveBeenCalledExactlyOnceWith('o', channel, { history_generation: undefined }, undefined, expect.any(AbortSignal))
    expect(s.onAuthors).not.toHaveBeenCalled()
  } finally { s.close() }
})

it('discards the startup page and authors across Channel selection', async () => {
  const held = deferred<Result<StartupResponse>>()
  const s = start(() => held.promise)
  try {
    const candidate = s.initialTimeline?.take(channel)
    s.initialTimeline?.select('other')
    s.initialTimeline?.select(channel)
    held.resolve({ ok: true, data: { channel_list: list, timeline: { channel_id: channel, page, authors: { identities } } } })
    expect(await s.initialChannels).toEqual({ ok: true, data: list })
    expect(await candidate?.result).toBeUndefined()
    candidate?.accept?.(page)
    expect(s.onAuthors).not.toHaveBeenCalled()
  } finally { s.close() }
})

it('observes a late startup 401 after the Organization selection closes', async () => {
  const held = deferred<Result<StartupResponse>>()
  const s = start(() => held.promise)
  s.close()
  held.resolve({ ok: false, kind: 'http', status: 401 })
  await s.startupReady
  expect(s.onEnded).toHaveBeenCalledOnce()
  expect(s.loadChannels).not.toHaveBeenCalled()
  expect(s.load).not.toHaveBeenCalled()
})

it('keeps startup Organization loss terminal within its selection', async () => {
  const s = start(async () => ({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' }))
  try {
    await s.startupReady
    expect(s.onUnavailableBeforeSession).toHaveBeenCalledOnce()
    expect(s.unavailable).toBe(true)
    expect(s.onEnded).not.toHaveBeenCalled()
    expect(s.loadChannels).not.toHaveBeenCalled()
    expect(s.load).not.toHaveBeenCalled()
  } finally { s.close() }
})

it('preserves a startup Channel denial while falling back to the Channel list', async () => {
  const denial = { ok: false, kind: 'http', status: 404, error: 'channel not found' } as const
  const s = start(async () => denial)
  try {
    const candidate = s.initialTimeline?.take(channel)
    expect(await s.initialChannels).toEqual({ ok: true, data: list })
    expect(await candidate?.result).toEqual(denial)
    expect(s.load).not.toHaveBeenCalled()
  } finally { s.close() }
})

it('holds fallback Channel and Timeline reads until Membership is confirmed and skips them on denial', async () => {
  for (const confirmed of [false, true]) {
    const membership = deferred<boolean>()
    const loadChannels = vi.fn(async (): Promise<Result<ChannelList>> => ({ ok: true, data: list }))
    const load = vi.fn(async (): Promise<Result<TimelinePage>> => ({ ok: true, data: page }))
    const s = startInitialSelection({
      organizationId: 'o',
      route: () => ({ organizationId: 'o', channelId: channel, topicId: null, panel: null }),
      accountSignal: new AbortController().signal,
      membershipConfirmed: membership.promise,
      load,
      loadStartup: async () => ({ ok: false, kind: 'network' }),
      loadChannels,
      onEnded: vi.fn(),
      onUnavailableBeforeSession: vi.fn(),
      onAuthors: vi.fn(),
    })
    try {
      await s.startupReady
      expect(loadChannels).not.toHaveBeenCalled()
      expect(load).not.toHaveBeenCalled()
      const candidate = s.initialTimeline?.take(channel)
      membership.resolve(confirmed)
      if (confirmed) {
        expect(await s.initialChannels).toEqual({ ok: true, data: list })
        expect(await candidate?.result).toEqual({ ok: true, data: page })
        expect(loadChannels).toHaveBeenCalledOnce()
        expect(load).toHaveBeenCalledOnce()
      } else {
        expect(await s.initialChannels).toEqual({ ok: false, kind: 'network' })
        expect(await candidate?.result).toBeUndefined()
        expect(loadChannels).not.toHaveBeenCalled()
        expect(load).not.toHaveBeenCalled()
      }
    } finally { s.close() }
  }
})

it('keeps /startup data private until Membership confirms', async () => {
  // Case 1: /startup resolves before Membership; denial drops all startup data without exposing it.
  {
    const membership = deferred<boolean>()
    const startup = deferred<Result<StartupResponse>>()
    const loadChannels = vi.fn(async (): Promise<Result<ChannelList>> => ({ ok: true, data: list }))
    const load = vi.fn(async (): Promise<Result<TimelinePage>> => ({ ok: true, data: page }))
    const onAuthors = vi.fn()
    const s = startInitialSelection({
      organizationId: 'o',
      route: () => ({ organizationId: 'o', channelId: channel, topicId: null, panel: null }),
      accountSignal: new AbortController().signal,
      membershipConfirmed: membership.promise,
      load,
      loadStartup: () => startup.promise,
      loadChannels,
      onEnded: vi.fn(),
      onUnavailableBeforeSession: vi.fn(),
      onAuthors,
    })
    const channelsPromise = s.initialChannels
    const candidate = s.initialTimeline?.take(channel)
    let channelsSettled = false
    let timelineSettled = false
    void channelsPromise?.then(() => { channelsSettled = true })
    void candidate?.result.then(() => { timelineSettled = true })

    startup.resolve({ ok: true, data: { channel_list: list, timeline: { channel_id: channel, page, authors: { identities } } } })
    await s.startupReady
    await Promise.resolve()
    expect(channelsSettled).toBe(false)
    expect(timelineSettled).toBe(false)
    expect(onAuthors).not.toHaveBeenCalled()

    membership.resolve(false)
    expect(await channelsPromise).toEqual({ ok: false, kind: 'network' })
    expect(await candidate?.result).toBeUndefined()
    candidate?.accept?.(page)
    expect(onAuthors).not.toHaveBeenCalled()
    expect(loadChannels).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
    s.close()
    expect(s.initialChannels).toBeUndefined()
  }

  // Case 2: close() before /startup resolves; a late /startup success populates nothing.
  {
    const membership = deferred<boolean>()
    const startup = deferred<Result<StartupResponse>>()
    const onAuthors = vi.fn()
    const s = startInitialSelection({
      organizationId: 'o',
      route: () => ({ organizationId: 'o', channelId: channel, topicId: null, panel: null }),
      accountSignal: new AbortController().signal,
      membershipConfirmed: membership.promise,
      load: vi.fn(async (): Promise<Result<TimelinePage>> => ({ ok: true, data: page })),
      loadStartup: () => startup.promise,
      loadChannels: vi.fn(async (): Promise<Result<ChannelList>> => ({ ok: true, data: list })),
      onEnded: vi.fn(),
      onUnavailableBeforeSession: vi.fn(),
      onAuthors,
    })
    const channelsPromise = s.initialChannels
    const candidate = s.initialTimeline?.take(channel)
    s.close()
    expect(s.initialChannels).toBeUndefined()

    startup.resolve({ ok: true, data: { channel_list: list, timeline: { channel_id: channel, page, authors: { identities } } } })
    await s.startupReady
    expect(await channelsPromise).toEqual({ ok: false, kind: 'network' })
    expect(await candidate?.result).toBeUndefined()
    candidate?.accept?.(page)
    expect(onAuthors).not.toHaveBeenCalled()
  }
})
