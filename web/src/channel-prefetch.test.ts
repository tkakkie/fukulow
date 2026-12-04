import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { listTimeline, type Result, type TimelinePage } from './api'
import { createChannelPrefetch } from './channel-prefetch'
import { createPassiveLatency } from './passive-latency'
import type { PrefetchEvidence } from './prefetch-evidence'
import { deferred } from './topic-test-helpers'

const generation = '00000000-0000-4000-8000-000000000515'
const page = { ok: true, data: { history_generation: generation, as_of_seq: 1, observed_seq: 1, items: [], has_more: false, authors: { identities: [] } } } satisfies Result<TimelinePage>

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())
afterEach(() => vi.unstubAllGlobals())

function qualified() {
  const gate = createPassiveLatency()
  for (let i = 0; i < 3; i++) gate.observe(gate.epoch, performance.now(), 80)
  return gate
}

it('reports an already-started transport until it settles, after the cancel clears its timer', async () => {
  let observe: Extract<PrefetchEvidence, { kind: 'controller' }> | undefined
  vi.stubGlobal('__fukulowPrefetchEvidence', (event: PrefetchEvidence) => {
    if (event.kind === 'controller') observe = event
  })
  const response = deferred<Result<TimelinePage>>()
  const pool = createChannelPrefetch({ gate: qualified(), load: () => response.promise })
  const cancel = pool.start('a', generation, () => true)
  expect(observe?.pending('a')).toEqual({ timers: 1, callbacks: 0, queuedFetches: 0, inFlight: 1 })
  expect(observe?.pending('other')).toEqual({ timers: 0, callbacks: 0, queuedFetches: 0, inFlight: 0 })
  cancel?.()
  expect(observe?.pending('a')).toEqual({ timers: 0, callbacks: 0, queuedFetches: 0, inFlight: 1 })
  response.resolve(page)
  await Promise.resolve()
  expect(observe?.pending('a')).toEqual({ timers: 0, callbacks: 0, queuedFetches: 0, inFlight: 0 })
})

it('reports a scheduled discard callback until the microtask runs', async () => {
  let observe: Extract<PrefetchEvidence, { kind: 'controller' }> | undefined
  vi.stubGlobal('__fukulowPrefetchEvidence', (event: PrefetchEvidence) => {
    if (event.kind === 'controller') observe = event
  })
  const pool = createChannelPrefetch({ gate: qualified(), load: async () => page })
  const callback = vi.fn()
  pool.start('a', generation, () => true)
  pool.select('a')
  pool.take('a')?.onDiscard(callback)
  await Promise.resolve()
  pool.discard()
  expect(observe?.pending('a')).toEqual({ timers: 0, callbacks: 1, queuedFetches: 0, inFlight: 0 })
  expect(callback).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(callback).toHaveBeenCalledTimes(1)
  expect(observe?.pending('a')).toEqual({ timers: 0, callbacks: 0, queuedFetches: 0, inFlight: 0 })
})

it('joins one in-flight read and takes a completed read synchronously', async () => {
  const first = deferred<Result<TimelinePage>>()
  const load = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(page)
  const pool = createChannelPrefetch({ gate: qualified(), load })
  const cancel = pool.start('a', generation, () => true)
  expect(pool.take('a')).toBeUndefined()
  pool.select('a')
  cancel?.()
  const claimed = pool.take('a')!
  expect(claimed.completed).toBeUndefined()
  expect(claimed.result).toBe(claimed.result)
  expect(pool.take('a')).toBeUndefined()
  first.resolve({ ...page, data: { ...page.data, items: [] } })
  expect(await claimed.result).toEqual(page)
  claimed.finish()
  pool.start('b', generation, () => true)
  await Promise.resolve()
  pool.select('b')
  expect(pool.take('b')?.completed).toEqual(page)
  pool.discard()
  expect(load).toHaveBeenCalledTimes(2)
})

it('releases the waiter at the original expiry and ignores completion after abort, with no queued intent', async () => {
  const pending = deferred<Result<TimelinePage>>()
  const load = vi.fn((_ch: string, _gen: string, _signal: AbortSignal) => pending.promise)
  const pool = createChannelPrefetch({ gate: qualified(), load })
  pool.start('a', generation, () => true)
  await vi.advanceTimersByTimeAsync(2_990)
  pool.select('a')
  const read = pool.take('a')!
  const result = read.result
  await vi.advanceTimersByTimeAsync(10)
  expect(read.signal.aborted).toBe(true)
  expect(await result).toBeUndefined()
  expect(pool.start('b', generation, () => true)).toBeUndefined()
  expect(pool.start('c', generation, () => true)).toBeUndefined()
  pending.resolve({ ...page, data: { ...page.data, items: [] } })
  await Promise.resolve()
  expect(load).toHaveBeenCalledTimes(1)
  expect(read.completed).toBeUndefined()
  expect(pool.take('a')).toBeUndefined()
})

it('supersedes an unselected intent without starting a new request while its transport drains', async () => {
  const pending = deferred<Result<TimelinePage>>()
  const load = vi.fn((_ch: string, _gen: string, _signal: AbortSignal) => pending.promise)
  const pool = createChannelPrefetch({ gate: qualified(), load })
  pool.start('a', generation, () => true)
  pool.start('b', generation, () => true)
  expect(load.mock.calls[0][2].aborted).toBe(true)
  pool.select('b')
  pending.resolve({ ...page, data: { ...page.data, items: [] } })
  await Promise.resolve()
  expect(load).toHaveBeenCalledTimes(1)
  expect(pool.take('b')).toBeUndefined()
})

for (const retryAfter of [undefined, '4']) {
  it(`honors 503 with Retry-After ${retryAfter ?? 'absent'} without automatic retry`, async () => {
    const fetch = vi.fn(async () => new Response('{"error":"overload"}', {
      status: 503, headers: retryAfter ? { 'Retry-After': retryAfter } : undefined,
    }))
    const pool = createChannelPrefetch({
      gate: qualified(),
      load: (channel, gen, signal) => listTimeline('org', channel, { history_generation: gen }, fetch, signal, 'speculative'),
    })
    pool.start('a', generation, () => true)
    pool.select('a')
    const claimed = pool.take('a')!
    expect(await claimed.result).toMatchObject({ ok: false, kind: 'network', serverStatus: 503 })
    claimed.finish()
    await vi.advanceTimersByTimeAsync(retryAfter ? 3_999 : 999)
    expect(pool.start('b', generation, () => true)).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    pool.start('b', generation, () => true)
    expect(fetch).toHaveBeenCalledTimes(2)
    pool.discard()
  })
}

it('keeps the one transport bound across Organization controller replacement', async () => {
  const old = deferred<Result<TimelinePage>>()
  const options = { gate: qualified(), load: vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue(page) }
  const before = createChannelPrefetch(options)
  const after = createChannelPrefetch(options)
  before.start('same-id', generation, () => true)
  before.discard()
  expect(after.start('same-id', generation, () => true)).toBeUndefined()
  expect(options.load).toHaveBeenCalledTimes(1)
  old.resolve({ ...page, data: { ...page.data, items: [] } })
  await Promise.resolve()
  expect(after.start('same-id', generation, () => true)).toBeTypeOf('function')
  await Promise.resolve()
  after.discard()
  expect(options.load).toHaveBeenCalledTimes(2)
})
