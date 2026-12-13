import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ok } from './adapter-test-helpers.svelte'
import type { ChannelEventPage, Dm, MessagePage, Result } from './api'
import { createDesktopNotifications } from './desktop-notifications'
import { createNotificationDelivery } from './notification-delivery'
import { notificationEvent } from './notification-events'
import { browserNotifications, create, eventPage, history, listRow, mentioned } from './notification-test-helpers'
import { moveEvent } from './protocol-test-helpers'
import { deferred } from './topic-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function setup(random = () => 0) {
  const browser = browserNotifications()
  const account = createDesktopNotifications()
  account.startSession('page-session')
  const readEvents = vi.fn<Parameters<typeof createNotificationDelivery>[0]['readEvents']>()
  const readMessage = vi.fn<Parameters<typeof createNotificationDelivery>[0]['readMessage']>()
  const navigate = vi.fn()
  const readPosition = vi.fn((_channel: string, _topic: string | null): number | undefined => undefined)
  const delivery = createNotificationDelivery({ account, organizationId: 'org', selfId: 'me',
    allowed: () => true, history: () => history, readPosition, readEvents, readMessage, navigate, deleted: () => false,
    confirmSession: show => show(), random })
  await account.setEnabled(true)
  return {
    ...browser, account, delivery, readEvents, readMessage, navigate, readPosition,
    baseline: (w: number, mentions = 0, id = 'A') => delivery.baseline(listRow(id, w, { mention_unread_count: mentions }), delivery.capture()),
    message: (message: ReturnType<typeof mentioned>) => delivery.event(notificationEvent(create(message))!),
    seqs: () => browser.shown.map(notification => JSON.parse(notification.options.tag!)[2] as number),
  }
}

it('only displays hidden-page DM or Mention creates and decides a visible Message once', async () => {
  const c = await setup()
  c.message(mentioned(10))
  c.baseline(10)
  c.message(mentioned(10))
  c.document.visibilityState = 'visible'
  c.message(mentioned(11))
  c.document.visibilityState = 'hidden'
  c.message(mentioned(11))
  c.message(mentioned(12, 'A', { sender: 'me' }))
  c.message(mentioned(13, 'A', { deleted: true }))
  c.message(mentioned(14, 'A', { mentions: [] }))
  c.message(mentioned(15, 'A', { version: 17, body: 'Secret body' }))
  const dm: Dm = { ...listRow('B', 0), kind: 'dm', peer: { id: 'other', name: 'Other', active: true } }
  c.delivery.baseline(dm, c.delivery.capture())
  c.message(mentioned(1, 'B', { mentions: [] }))

  expect(c.shown.map(n => n.title)).toEqual(['新しいメンションがあります', '新しいダイレクトメッセージがあります'])
  expect(c.shown[0].options).toEqual({ tag: '["org","A",15]', data: {
    sessionId: expect.any(String), organizationId: 'org', channelId: 'A', messageId: 'id15',
  } })
  c.account.reset()
  expect(c.shown.every(n => n.close.mock.calls.length === 1)).toBe(true)
  c.delivery.close()
})

it('applies the held read position to its own scope, including a Topic without a held position', async () => {
  const c = await setup()
  c.baseline(10)
  c.baseline(20)
  c.readPosition.mockImplementation((_channel, topic) => topic === null || topic === 'read-topic' ? 90 : undefined)
  c.message(mentioned(11))
  c.message(mentioned(12, 'A', { topic_id: 'read-topic' }))
  c.message(mentioned(13, 'A', { topic_id: 'unheld-topic' }))
  expect(c.seqs()).toEqual([13])
  c.delivery.close()
})

it('deduplicates across sources and advances only through gap-free event positions of every kind', async () => {
  const c = await setup()
  c.baseline(10)
  c.message(mentioned(13))
  c.message(mentioned(13))
  c.baseline(14, 1)
  c.readEvents.mockResolvedValueOnce(ok(eventPage([create(mentioned(11)), moveEvent(12), create(mentioned(13)), create(mentioned(14))])))
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.readEvents.mock.calls[0][1]).toEqual({ after_seq: 10, limit: 50, history_generation: history })
  expect(c.seqs()).toEqual([13, 11, 14])
  c.message(mentioned(11))
  c.message(mentioned(14))
  expect(c.seqs()).toEqual([13, 11, 14])
  c.baseline(15, 1)
  c.readEvents.mockResolvedValueOnce(ok(eventPage([create(mentioned(15))])))
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.readEvents.mock.calls[1][1].after_seq).toBe(14)
  c.delivery.close()
})

it('continues a capped page from its last position when new demand arrives during the drain', async () => {
  const c = await setup()
  const first = deferred<Result<ChannelEventPage>>()
  c.readEvents.mockReturnValueOnce(first.promise)
  c.baseline(0)
  c.baseline(50, 1)
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.baseline(100, 1)
  await vi.advanceTimersByTimeAsync(2000)
  expect(c.readEvents).toHaveBeenCalledOnce()
  expect(c.seqs()).toEqual([])
  const creates = Array.from({ length: 100 }, (_, i) => create(mentioned(i + 1)))
  c.readEvents.mockResolvedValueOnce(ok(eventPage(creates.slice(50))))
  first.resolve(ok(eventPage(creates.slice(0, 50), true)))
  await vi.advanceTimersByTimeAsync(0)
  expect(c.readEvents.mock.calls.map(([, query]) => [query.after_seq, query.limit])).toEqual([[0, 50], [50, 50]])
  expect(c.seqs()).toEqual(Array.from({ length: 100 }, (_, i) => i + 1))
  c.delivery.close()
})

it('runs at most two drains and admits queued Channels and a failed drain retry in FIFO order', async () => {
  const c = await setup()
  const requests = new Map<string, ReturnType<typeof deferred<Result<ChannelEventPage>>>>()
  let inFlight = 0, peak = 0
  c.readEvents.mockImplementation(channel => {
    const request = deferred<Result<ChannelEventPage>>()
    requests.set(channel, request)
    peak = Math.max(peak, ++inFlight)
    return request.promise.finally(() => { inFlight-- })
  })
  const order = () => c.readEvents.mock.calls.map(([channel]) => channel)
  const complete = async (channel: string, through = 1) => {
    const events = Array.from({ length: through }, (_, i) => create(mentioned(i + 1, channel)))
    requests.get(channel)!.resolve(ok(eventPage(events)))
    await vi.advanceTimersByTimeAsync(0)
  }
  for (const channel of ['A', 'B', 'C', 'D', 'E']) {
    c.baseline(0, 0, channel)
    c.baseline(1, 1, channel)
  }
  await vi.advanceTimersByTimeAsync(1200)
  expect(order()).toEqual(['A', 'B'])
  c.baseline(2, 2, 'C')
  requests.get('A')!.resolve({ ok: false, kind: 'network', retryAfterMs: 1000 })
  await vi.advanceTimersByTimeAsync(0)
  expect(order()).toEqual(['A', 'B', 'C'])
  await vi.advanceTimersByTimeAsync(1000)
  expect(order()).toEqual(['A', 'B', 'C'])
  await complete('B')
  expect(order()).toEqual(['A', 'B', 'C', 'D'])
  await complete('C', 2)
  expect(order()).toEqual(['A', 'B', 'C', 'D', 'E'])
  await complete('D')
  expect(order()).toEqual(['A', 'B', 'C', 'D', 'E', 'A'])
  await complete('E')
  await complete('A')
  expect(peak).toBe(2)
  expect(inFlight).toBe(0)
  expect(c.shown.map(n => JSON.parse(n.options.tag!).slice(1))).toEqual([
    ['B', 1], ['C', 1], ['C', 2], ['D', 1], ['E', 1], ['A', 1],
  ])
  c.delivery.close()
})

it('drops revoked queued drains and frees a slot when an active drain is revoked', async () => {
  const c = await setup()
  const pending = deferred<Result<ChannelEventPage>>()
  c.readEvents.mockImplementation(() => pending.promise)
  for (const channel of ['A', 'B', 'C', 'D']) {
    c.baseline(0, 0, channel)
    c.baseline(1, 1, channel)
  }
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.readEvents.mock.calls.map(([channel]) => channel)).toEqual(['A', 'B'])
  c.delivery.fence('C')
  c.delivery.fence('A')
  await vi.advanceTimersByTimeAsync(0)
  expect(c.readEvents.mock.calls[0][2].aborted).toBe(true)
  expect(c.readEvents.mock.calls.map(([channel]) => channel)).toEqual(['A', 'B', 'D'])
  c.delivery.close()
})

it.each([[0, 8000], [0.5, 9500], [0.999, 10997]])('bounds the jittered maximum wait for random draw %s', async (draw, wait) => {
  const c = await setup(() => draw)
  let w = 0
  c.readEvents.mockImplementation(async () => ok(eventPage(Array.from({ length: w }, (_, i) => create(mentioned(i + 1))))))
  c.baseline(0)
  for (let elapsed = 0; elapsed < wait - 1; elapsed += 1000) {
    c.baseline(++w, 1)
    await vi.advanceTimersByTimeAsync(Math.min(1000, wait - 1 - elapsed))
  }
  expect(c.readEvents).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.delivery.close()
})

it('recovers distant live Creates without skipping the undecided positions', async () => {
  const c = await setup()
  c.baseline(0)
  const creates = Array.from({ length: 202 }, (_, i) => create(mentioned(i + 1)))
  for (let seq = 2; seq <= 202; seq += 2) c.message(mentioned(seq))
  for (let after = 2; after < 202; after += 50) {
    c.readEvents.mockResolvedValueOnce(ok(eventPage(creates.slice(after, after + 50), after + 50 < 202)))
  }
  c.message(mentioned(1))
  c.message(mentioned(202))
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.seqs().sort((a, b) => a - b)).toEqual(Array.from({ length: 202 }, (_, i) => i + 1))
  c.delivery.close()
})

it('resumes a failed later page while retaining staged Creates and deduplicating live overlap', async () => {
  const c = await setup()
  const first = Array.from({ length: 50 }, (_, i) => create(mentioned(i + 1)))
  c.readEvents
    .mockResolvedValueOnce(ok(eventPage(first, true)))
    .mockResolvedValueOnce({ ok: false, kind: 'network' })
    .mockResolvedValueOnce(ok(eventPage([create(mentioned(51)), create(mentioned(52))])))
  c.baseline(0)
  c.baseline(52, 1)
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.seqs()).toEqual([])
  c.message(mentioned(52))
  c.message(mentioned(52))
  await vi.advanceTimersByTimeAsync(500)
  expect(c.readEvents.mock.calls.map(([, query]) => query.after_seq)).toEqual([0, 50, 50])
  expect(c.seqs().sort((a, b) => a - b)).toEqual(Array.from({ length: 52 }, (_, i) => i + 1))
  c.delivery.close()
})

it('requires a fresh baseline after revocation and re-grant and rejects the previous epoch', async () => {
  const c = await setup()
  c.baseline(0)
  c.message(mentioned(1))
  const staleList = c.delivery.capture()
  c.delivery.fence('A')
  c.delivery.fence('A')
  expect(c.shown[0].close).toHaveBeenCalledOnce()
  c.delivery.baseline(listRow('A', 1), staleList)
  c.message(mentioned(2))
  c.baseline(3)
  c.message(mentioned(3))
  c.message(mentioned(4))
  expect(c.seqs()).toEqual([1, 4])
  c.delivery.close()
})

it('pauses on list omission and seeds the floor from the returning baseline', async () => {
  const c = await setup()
  const pending = deferred<Result<ChannelEventPage>>()
  c.readEvents.mockReturnValueOnce(pending.promise)
  c.baseline(0)
  c.message(mentioned(1))
  c.message(mentioned(7))
  c.baseline(3, 1)
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.readEvents).toHaveBeenCalledOnce()

  c.delivery.ordinaryList([], c.delivery.capture(), false)
  expect(c.shown[0].close).toHaveBeenCalledOnce()
  expect(c.shown[1].close).toHaveBeenCalledOnce()
  expect(c.readEvents.mock.calls[0][2].aborted).toBe(true)
  c.message(mentioned(4))
  pending.resolve(ok(eventPage([create(mentioned(2)), create(mentioned(3))])))
  await vi.advanceTimersByTimeAsync(0)
  expect(c.seqs()).toEqual([1, 7])

  c.delivery.ordinaryList([listRow('A', 5, { mention_unread_count: 1 })], c.delivery.capture(), false)
  c.message(mentioned(5))
  c.message(mentioned(7))
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.readEvents).toHaveBeenCalledOnce()
  expect(c.seqs()).toEqual([1, 7])

  c.readEvents.mockResolvedValueOnce(ok(eventPage([create(mentioned(6))])))
  c.baseline(6, 1)
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.readEvents.mock.calls[1][1].after_seq).toBe(5)
  expect(c.seqs()).toEqual([1, 7, 6])
  c.delivery.close()
})

it('rejects a non-contiguous page atomically and retries through A10 backoff', async () => {
  const c = await setup()
  c.baseline(0)
  c.baseline(3, 1)
  c.readEvents.mockResolvedValueOnce(ok(eventPage([create(mentioned(1)), create(mentioned(3))])))
  c.readEvents.mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 1000 })
  c.readEvents.mockResolvedValueOnce(ok(eventPage([create(mentioned(1)), create(mentioned(2)), create(mentioned(3))])))
  await vi.advanceTimersByTimeAsync(1200)
  expect(c.shown).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(500)
  expect(c.readEvents).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(999)
  expect(c.readEvents).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(c.seqs()).toEqual([1, 2, 3])
  c.delivery.close()
})

it('focuses on click and uses only the authorized current scope from the response', async () => {
  const c = await setup()
  c.baseline(0)
  c.message(mentioned(1))
  const read = deferred<Result<MessagePage>>()
  c.readMessage.mockReturnValueOnce(read.promise)
  c.shown[0].onclick?.()
  expect(c.focus).toHaveBeenCalledOnce()
  expect(c.navigate).not.toHaveBeenCalled()
  expect(c.readMessage.mock.calls[0][1]).toEqual({ after_seq: 0, limit: 1, history_generation: history })
  read.resolve(ok({ messages: [mentioned(1, 'A', { topic_id: 'moved' })], as_of_seq: 1, observed_seq: 1, has_more: false, history_generation: history }))
  await vi.advanceTimersByTimeAsync(0)
  expect(c.navigate).toHaveBeenCalledExactlyOnceWith('A', 'moved')
  c.delivery.close()
})

it('focuses without a read when the notification ids do not match its Session or Organization', async () => {
  const c = await setup()
  c.baseline(0)
  c.message(mentioned(1))
  c.message(mentioned(2))
  c.shown[0].data.sessionId = 'previous-session'
  c.shown[1].data.organizationId = 'other-organization'
  c.shown[0].onclick?.()
  c.shown[1].onclick?.()
  expect(c.focus).toHaveBeenCalledTimes(2)
  expect(c.readMessage).not.toHaveBeenCalled()
  expect(c.navigate).not.toHaveBeenCalled()
  c.delivery.close()
})
