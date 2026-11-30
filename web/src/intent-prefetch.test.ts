import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createIntentPrefetch } from './intent-prefetch'
import { deferred } from './topic-test-helpers'
import type { Result, TimelinePage } from './api'

const success = async (): Promise<Result<TimelinePage>> => ({
  ok: true, data: { history_generation: 'generation', as_of_seq: 0, items: [], has_more: false },
})

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('waits for keyboard focus to stay and aborts on leave', async () => {
  const pool = createIntentPrefetch(vi.fn())
  const load = vi.fn<(signal: AbortSignal) => Promise<Result<TimelinePage>>>(success)
  const brief = pool.start('channel', 'A', undefined, 'focus', 'generation', load)!
  await vi.advanceTimersByTimeAsync(119)
  expect(load).not.toHaveBeenCalled()
  brief()
  await vi.advanceTimersByTimeAsync(500)
  expect(load).not.toHaveBeenCalled()

  const settled = pool.start('channel', 'A', undefined, 'focus', 'generation', load)!
  await vi.advanceTimersByTimeAsync(120)
  const signal = load.mock.calls[0][0]
  expect(signal.aborted).toBe(false)
  settled()
  expect(signal.aborted).toBe(true)
  expect(pool.take('channel', 'A')).toBeUndefined()
})

it('lets pointerleave cancel the first page already fetched by focus', async () => {
  const pool = createIntentPrefetch(vi.fn())
  const load = vi.fn<(signal: AbortSignal) => Promise<Result<TimelinePage>>>(success)
  pool.start('channel', 'A', undefined, 'focus', 'generation', load)
  await vi.advanceTimersByTimeAsync(120)
  const leave = pool.start('channel', 'A', undefined, 'pointer', 'generation', load)
  leave?.()
  expect(load).toHaveBeenCalledOnce()
  expect(load.mock.calls[0][0].aborted).toBe(true)
  expect(pool.take('channel', 'A')).toBeUndefined()
})

it('aborts the old intent and keeps one transport in flight across first-page types', async () => {
  const pool = createIntentPrefetch(vi.fn())
  const pending = deferred<Result<TimelinePage>>()
  const timeline = vi.fn<(signal: AbortSignal) => Promise<Result<TimelinePage>>>(() => pending.promise)
  const topic = vi.fn(async () => ({ ok: true as const, data: { history_generation: 'generation', as_of_seq: 0, messages: [], has_more: false } }))
  pool.start('channel', 'A', undefined, 'pointer', 'generation', timeline)
  await vi.advanceTimersByTimeAsync(0)
  pool.start('topic', 'A', 'T', 'pointer', 'generation', topic)
  await vi.advanceTimersByTimeAsync(0)
  expect(timeline.mock.calls[0][0].aborted).toBe(true)
  expect(topic).not.toHaveBeenCalled()
  pending.resolve(await success())
  await vi.advanceTimersByTimeAsync(0)
  expect(topic).toHaveBeenCalledOnce()
  expect(pool.take('channel', 'A')).toBeUndefined()
  const claimed = pool.take('topic', 'A', 'T')!
  expect((await claimed.result)?.ok).toBe(true)
  expect(pool.take('topic', 'A', 'T')).toBeUndefined()
  claimed.release()
})

it('honors admission Retry-After across targets without scheduling a retry', async () => {
  const pool = createIntentPrefetch(vi.fn())
  const load = vi.fn(success).mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 2_000 })
  pool.start('channel', 'A', undefined, 'pointer', 'generation', load)
  await vi.advanceTimersByTimeAsync(1_999)
  pool.start('channel', 'B', undefined, 'pointer', 'generation', load)
  expect(load).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(load).toHaveBeenCalledOnce()
  pool.start('channel', 'B', undefined, 'pointer', 'generation', load)
  await vi.advanceTimersByTimeAsync(0)
  expect(load).toHaveBeenCalledTimes(2)
  pool.discard()
})

it('drops a completed page on expiry or navigation elsewhere', async () => {
  const pool = createIntentPrefetch(vi.fn())
  const load = vi.fn(success)
  pool.start('channel', 'B', undefined, 'pointer', 'generation', load)
  await vi.advanceTimersByTimeAsync(3_000)
  expect(pool.take('channel', 'B')).toBeUndefined()
  pool.start('channel', 'B', undefined, 'pointer', 'generation', load)
  await vi.advanceTimersByTimeAsync(0)
  const before = { target: { organizationId: 'org', channelId: 'A', topicId: null, panel: null },
    previousTab: null, focus: 'composer', revision: 1 } as const
  pool.navigate('org', before, { ...before, target: { ...before.target, panel: 'members' }, revision: 2 })
  expect(pool.take('channel', 'B')).toBeUndefined()
})
