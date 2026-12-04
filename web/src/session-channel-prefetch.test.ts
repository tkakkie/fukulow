import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import type { Result, TimelinePage } from './api'
import { createPassiveLatency } from './passive-latency'
import { createSession } from './session'
import type { TopicsApi } from './topics'
import { deferred } from './topic-test-helpers'

const GEN = '00000000-0000-4000-8000-000000000515'
const NEXT = '00000000-0000-4000-8000-000000000516'
function timeline(ch: string, body: string, generation = GEN, seq = 1): Result<TimelinePage> {
  const message = { ...record(seq, ch), body }
  return ok({
    history_generation: generation, as_of_seq: seq, observed_seq: seq, has_more: false,
    items: [{ kind: 'message', message }],
    authors: { identities: [{ id: message.sender, name: `Sender of ${body}`, deactivated: false }] },
  })
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function fixture({ slow = true, account = new AbortController(), organizationId = 'org', injectLatency = true } = {}) {
  const net = fakeNetwork()
  const gate = createPassiveLatency()
  if (slow) for (let i = 0; i < 3; i++) gate.observe(gate.epoch, performance.now(), 80)
  const pending = deferred<Result<TimelinePage>>()
  const listTimeline = vi.fn<TopicsApi['listTimeline']>(async (id, query, _signal, reason) =>
    reason === 'speculative' ? pending.promise : timeline(id, 'normal page', query?.history_generation ?? GEN))
  const onEnded = vi.fn()
  const onTimelineAuthors = vi.fn()
  const options = net.options()
  const session = createSession({
    ...options, organizationId, selfId: 'me', accountSignal: account.signal, onEnded, onTimelineAuthors,
    ...(injectLatency ? { prefetchLatency: gate } : {}),
    channelsApi: {
      listChannels: async () => ok({ history_generation: GEN, channels: ['start', 'a', 'b'].map(id => channel(id)) }),
      createChannel: vi.fn(),
    },
    topicsApi: { ...options.topicsApi!, listTimeline },
  })
  net.socket.onReady()
  await settle()
  net.subscribed('start', 1)
  await settle()
  expect(session.sync.get().historyGeneration).toBe(GEN)
  onTimelineAuthors.mockClear()
  function select(id = 'a') { session.channels.select(id) }
  const requests = () => listTimeline.mock.calls.filter(([id]) => id === 'a').map(call => call[3] ?? 'normal')
  const lines = () => session.topics.get('a').lines.map(line => line.kind === 'message' && line.message.body)
  return { session, net, gate, pending, listTimeline, onEnded, onTimelineAuthors, requests, select, lines, account }
}

for (const timing of ['in-flight', 'completed', 'immediate'] as const) {
  it(`uses just the ${timing} GET, keeps W and rows private until selection and publishes once after matching confirmation`, async () => {
    const f = await fixture()
    try {
      const onLines = vi.fn(() => f.lines())
      f.session.topics.subscribe(onLines, 'a')
      const topicReads = f.net.topicHistory.length
      const replyReads = f.net.replyHistory.length
      const cancel = f.session.prefetchChannel('a')
      expect(cancel).toBeTypeOf('function')
      if (timing === 'completed') { f.pending.resolve(timeline('a', 'private page')); await settle() }
      expect(f.net.subscribeCount('a')).toBe(0)
      expect(f.session.sync.get().channels.a?.cursor ?? null).toBeNull()
      expect(f.net.markReads).toEqual([])
      expect(f.lines()).toEqual([])
      expect(f.onTimelineAuthors).not.toHaveBeenCalled()
      expect(f.requests()).toEqual(['speculative'])
      f.select()
      cancel?.()
      if (timing === 'in-flight') await settle()
      if (timing !== 'completed') f.pending.resolve(timeline('a', 'private page'))
      await settle()
      expect(f.net.subscribeCount('a')).toBe(1)
      expect(f.session.sync.get().channels.a.cursor).toBe(1)
      expect(f.session.sync.get().channels.a.messages).toEqual([])
      expect(f.lines()).toEqual([])
      f.net.subscribed('b', 1)
      await settle()
      expect(f.lines()).toEqual([])
      expect(f.onTimelineAuthors).not.toHaveBeenCalled()
      f.net.subscribed('a', 1)
      await settle()
      expect(f.lines()).toEqual(['private page'])
      expect(f.onTimelineAuthors).toHaveBeenCalledExactlyOnceWith([{ id: 'other', name: 'Sender of private page', deactivated: false }])
      expect(onLines.mock.results.filter(r => r.value?.includes('private page'))).toHaveLength(1)
      expect(f.requests()).toEqual(['speculative'])
      expect(f.net.topicHistory).toHaveLength(topicReads)
      expect(f.net.replyHistory).toHaveLength(replyReads)
      expect(f.net.markReads).toEqual([])
    } finally { f.session.close() }
  })
}

it('drops the staged page immediately on disconnect', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.select()
    f.pending.resolve(timeline('a', 'staged page'))
    await settle()
    expect(f.session.topics.get('a').awaitingConfirmation).toBe(true)
    f.net.socket.onClose(1006)
    await settle()
    expect(f.session.topics.get('a').awaitingConfirmation).toBe(false)
    expect(f.lines()).toEqual([])
  } finally { f.session.close() }
})

it('retry replaces a staged page with an authorized read while confirmation is stalled', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.select()
    f.pending.resolve(timeline('a', 'staged page'))
    await settle()
    expect(f.session.topics.get('a').awaitingConfirmation).toBe(true)
    expect(await f.session.topics.loadMain('a')).toBe(true)
    expect(f.requests()).toEqual(['speculative', 'invalidation recovery'])
    expect(f.lines()).toEqual(['normal page'])
    f.net.subscribed('a', 1)
    await settle()
    expect(f.lines()).toEqual(['normal page'])
  } finally { f.session.close() }
})

it('recovers an expired staged page without waiting for subscribe confirmation', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.select()
    f.pending.resolve(timeline('a', 'staged page'))
    await settle()
    expect(f.net.subscribeCount('a')).toBe(1)
    expect(f.session.topics.get('a').awaitingConfirmation).toBe(true)
    expect(f.requests()).toEqual(['speculative'])
    expect(f.lines()).toEqual([])

    await vi.advanceTimersByTimeAsync(3_001)
    expect(f.session.sync.get().channels.a.subscription?.confirmed).toBe(false)
    expect(f.requests()).toEqual(['speculative', 'invalidation recovery'])
    expect(f.session.topics.get('a').awaitingConfirmation).toBe(false)
    expect(f.lines()).toEqual(['normal page'])

    f.net.subscribed('a', 1)
    await settle()
    expect(f.requests()).toEqual(['speculative', 'invalidation recovery'])
    expect(f.lines()).toEqual(['normal page'])
  } finally { f.session.close() }
})

it('recovers a staged page once on an online event and keeps the recovered page after late confirmation', async () => {
  const browser = new EventTarget()
  vi.stubGlobal('window', browser)
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('navigator', { onLine: true })
  const f = await fixture()
  try {
    const onLines = vi.fn(() => f.lines())
    f.session.topics.subscribe(onLines, 'a')
    f.session.prefetchChannel('a')
    f.select()
    f.pending.resolve(timeline('a', 'staged page'))
    await settle()
    expect(f.net.subscribeCount('a')).toBe(1)
    expect(f.session.topics.get('a').awaitingConfirmation).toBe(true)
    expect(f.requests()).toEqual(['speculative'])
    expect(f.lines()).toEqual([])

    const recovery = deferred<Result<TimelinePage>>()
    f.listTimeline.mockImplementationOnce(() => recovery.promise)
    browser.dispatchEvent(new Event('online'))
    await settle()
    expect(f.session.sync.get().channels.a.subscription?.confirmed).toBe(false)
    expect(f.requests()).toEqual(['speculative', 'invalidation recovery'])
    expect(f.lines()).toEqual([])

    browser.dispatchEvent(new Event('online'))
    await settle()
    expect(await f.session.topics.loadMain('a')).toBe(false)
    expect(f.requests()).toEqual(['speculative', 'invalidation recovery'])
    recovery.resolve(timeline('a', 'recovered page'))
    await settle()
    expect(f.session.topics.get('a').awaitingConfirmation).toBe(false)
    expect(f.lines()).toEqual(['recovered page'])

    f.net.subscribed('a', 1)
    await vi.advanceTimersByTimeAsync(3_001)
    await settle()
    expect(f.session.sync.get().channels.a.subscription?.confirmed).toBe(true)
    expect(f.requests()).toEqual(['speculative', 'invalidation recovery'])
    expect(f.lines()).toEqual(['recovered page'])
    expect(onLines.mock.results.flatMap(result => result.value)).not.toContain('staged page')
    expect(f.onTimelineAuthors).toHaveBeenCalledExactlyOnceWith([{ id: 'other', name: 'Sender of recovered page', deactivated: false }])
  } finally { f.session.close() }
})

for (const boundary of ['sign-out', 'Organization switch', 'Channel access revocation'] as const) {
  it(`issues no recovery GET on discard across ${boundary}`, async () => {
    const f = await fixture()
    try {
      f.session.prefetchChannel('a')
      f.select()
      f.pending.resolve(timeline('a', 'staged page'))
      await settle()
      expect(f.session.topics.get('a').awaitingConfirmation).toBe(true)

      f.session.discardChannelPrefetch()
      if (boundary === 'sign-out') f.account.abort()
      if (boundary === 'Organization switch') f.session.close()
      if (boundary === 'Channel access revocation') f.net.event({ type: 'channel_access_revoked', channel_id: 'a' })
      f.session.discardChannelPrefetch()
      await settle()
      expect(f.requests()).toEqual(['speculative'])
      expect(f.lines()).toEqual([])
    } finally { f.session.close() }
  })
}

it('issues no recovery GET when discarding an unselected page', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.pending.resolve(timeline('a', 'unselected page'))
    await settle()

    f.session.discardChannelPrefetch()
    await vi.advanceTimersByTimeAsync(3_001)
    expect(f.requests()).toEqual(['speculative'])
    expect(f.net.subscribeCount('a')).toBe(0)
    expect(f.lines()).toEqual([])
  } finally { f.session.close() }
})

it('skips speculative reads without browser globals', async () => {
  const f = await fixture({ injectLatency: false })
  try {
    expect(f.session.prefetchChannel('a')).toBeUndefined()
    expect(f.requests()).toEqual([])
  } finally { f.session.close() }
})

for (const gate of ['unknown', 'fast'] as const) {
  it(`starts zero extra reads on a ${gate} link and uses the ordinary pre-confirmation path`, async () => {
    const f = await fixture({ slow: false })
    try {
      if (gate === 'fast') f.gate.observe(f.gate.epoch, performance.now(), 5)
      expect(f.session.prefetchChannel('a')).toBeUndefined()
      expect(f.requests()).toEqual([])
      f.select()
      await settle()
      expect(f.lines()).toEqual(['normal page'])
      expect(f.session.sync.get().channels.a.subscription?.confirmed).toBe(false)
      expect(f.requests()).toEqual(['normal'])
    } finally { f.session.close() }
  })
}

it('falls back once when the joined GET fails', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.select()
    f.pending.resolve({ ok: false, kind: 'network' })
    await settle()
    expect(f.lines()).toEqual(['normal page'])
    expect(f.requests()).toEqual(['speculative', 'invalidation recovery'])
  } finally { f.session.close() }
})

it('does not retry a claimed 503 through the ordinary bootstrap', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.select()
    f.pending.resolve({ ok: false, kind: 'network', serverStatus: 503, retryAfterMs: 3_000 })
    await settle()
    expect(f.session.sync.get().channels.a.historyError).toBe(true)
    expect(f.net.subscribeCount('a')).toBe(0)
    expect(f.requests()).toEqual(['speculative'])
  } finally { f.session.close() }
})

it('withholds a prefetched page on subscription denial', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.select()
    f.pending.resolve(timeline('a', 'discarded page'))
    await settle()
    f.net.event({ type: 'error', channel_id: 'a', code: 'channel_not_found' })
    await settle()
    expect(f.session.topics.get('a').unavailable).toBe(true)
    expect(f.lines()).toEqual([])
    expect(f.onTimelineAuthors).not.toHaveBeenCalled()
    expect(f.requests()).toEqual(['speculative'])
    f.select('b')
    await settle()
    f.net.subscribed('b', 1)
    await settle()
    expect(f.session.topics.get('b').main.asOfSeq).toBe(1)
  } finally { f.session.close() }
})

it('applies REST denial only to the selected Channel', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    f.pending.resolve({ ok: false, kind: 'http', status: 404, error: 'channel not found' })
    await settle()
    expect(f.session.sync.get().channels.a).toBeUndefined()
    f.select()
    await settle()
    expect(f.session.topics.get('a').unavailable).toBe(true)
    expect(f.net.subscribeCount('a')).toBe(0)
    expect(f.session.sync.get().organization).toBe('available')
    f.select('b')
    await settle()
    expect(f.session.topics.get('b').main.asOfSeq).toBe(1)
  } finally { f.session.close() }
})

for (const boundary of ['revoke away', 'revoke watched', 're-grant', 'organization unavailable', 'history reset', 'disconnect', 'account end', 'close'] as const) {
  it(`discards an abort-ignoring GET across ${boundary}`, async () => {
    const f = await fixture()
    try {
      f.session.prefetchChannel('a')
      const signal = f.listTimeline.mock.calls.find(call => call[0] === 'a')?.[2]
      if (boundary === 'revoke watched') f.select()
      if (boundary === 'revoke away' || boundary === 're-grant' || boundary === 'revoke watched') {
        f.net.event({ type: 'channel_access_revoked', channel_id: 'a' })
      }
      if (boundary === 're-grant') f.net.event({ type: 'channel_access_gained', channel_id: 'a' })
      if (boundary === 'organization unavailable') await f.session.sync.unavailable()
      if (boundary === 'history reset') f.session.sync.observeHistoryGeneration(NEXT)
      if (boundary === 'disconnect') f.net.socket.onClose(1006)
      if (boundary === 'account end') f.net.socket.onClose(4001)
      if (boundary === 'close') f.session.close()
      await settle()
      expect(signal?.aborted).toBe(true)
      f.pending.resolve(timeline('a', 'retired page'))
      await settle()
      expect(f.lines()).not.toContain('retired page')
      expect(f.net.subscribeCount('a')).toBe(0)
    } finally { f.session.close() }
  })
}

for (const invalidation of ['clamp', 'replay', 'tombstone', 'expiry'] as const) {
  it(`discards a staged page on ${invalidation} before confirmation`, async () => {
    const f = await fixture()
    try {
      f.session.prefetchChannel('a')
      f.select()
      f.pending.resolve(timeline('a', 'stale page'))
      await settle()
      expect(f.lines()).toEqual([])
      if (invalidation === 'expiry') await vi.advanceTimersByTimeAsync(3_001)
      if (invalidation === 'tombstone') {
        const message = { ...record(1, 'a'), version: 2, deleted: true }
        f.net.event({ type: 'message', seq: 2, kind: 'delete', message })
      }
      if (invalidation === 'replay') f.net.event({ type: 'message', seq: 2, kind: 'create', message: record(2, 'a') })
      await settle()
      expect(f.lines()).not.toContain('stale page')
      f.net.subscribed('a', invalidation === 'clamp' ? 0 : invalidation === 'expiry' ? 1 : 2)
      await settle()
      expect(f.lines()).not.toContain('stale page')
      expect(f.requests()).toHaveLength(2)
    } finally { f.session.close() }
  })
}

it('does not share a late result with the same Channel id in another Organization', async () => {
  const old = await fixture()
  const next = await fixture({ slow: false, organizationId: 'next' })
  try {
    old.session.prefetchChannel('a')
    old.session.close()
    next.select()
    old.pending.resolve(timeline('a', 'old Organization'))
    await settle()
    expect(next.lines()).toEqual(['normal page'])
    expect(next.requests()).toEqual(['normal'])
  } finally { old.session.close(); next.session.close() }
})

for (const replaced of [false, true]) {
  it(`follows C6 for an abort-ignoring late 401 from a ${replaced ? 'replaced' : 'current'} Session`, async () => {
    const f = await fixture()
    try {
      const cancel = f.session.prefetchChannel('a')
      cancel?.()
      f.session.close()
      if (replaced) f.account.abort()
      f.pending.resolve({ ok: false, kind: 'http', status: 401 })
      await settle()
      expect(f.onEnded).toHaveBeenCalledTimes(replaced ? 0 : 1)
    } finally { f.session.close() }
  })
}

it('ends the sample and result lifetime on in-place Session replacement', async () => {
  const f = await fixture()
  try {
    f.session.prefetchChannel('a')
    const signal = f.listTimeline.mock.calls.find(call => call[0] === 'a')?.[2]
    await f.session.sync.replaceSession('me')
    expect(f.gate.status()).toBe('unknown')
    expect(signal?.aborted).toBe(true)
    f.pending.resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(f.onEnded).not.toHaveBeenCalled()
  } finally { f.session.close() }
})
