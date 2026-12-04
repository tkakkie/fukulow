import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message, Result } from './api'
import type { SendTransition } from './protocol-types'
import type { RealtimeHandlers } from './realtime'
import { createSync } from './sync'
import { flush, record } from './sync-test-helpers'
import { deferred, ok } from './topic-test-helpers'
import type { ViewportRowCause, ViewportTicket } from './viewport-controller'
import { viewportFixture } from './viewport-test-helpers'

const timeoutMs = 100
let sync: ReturnType<typeof createSync> | undefined

beforeEach(() => vi.useFakeTimers())
afterEach(async () => {
  await sync?.close()
  sync = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function sendFixture() {
  const viewport = viewportFixture()
  const { controller } = viewport
  const requests: ReturnType<typeof deferred<Result<Message>>>[] = []
  let nextId = 0
  let socket!: RealtimeHandlers
  const first = record(1)
  const client = sync = createSync({
    selfId: 'me', newId: () => `send-${++nextId}`, requestTimeoutMs: timeoutMs,
    connect(handlers) { socket = handlers; return { send() {}, close() {} } },
    api: {
      listMessages: async () => ok({ messages: [first], as_of_seq: 1, observed_seq: 1, has_more: false, history_generation: first.history_generation }),
      listChannelEvents: async () => ({ ok: false, kind: 'network' }),
      sendMessage: () => {
        const request = deferred<Result<Message>>()
        requests.push(request)
        return request.promise
      },
    },
  })
  await client.start()
  socket.onReady()
  await client.watch('A')
  const timeline = client.getTimeline('A')

  function submit() {
    const send = controller.beginSend()
    let placement: ViewportTicket | null = null
    const observer = vi.fn((transition: SendTransition) => {
      if (transition.confirmation !== 'confirmed') return
      placement = send.claimAdmission()
      if (placement) controller.placeBottom(placement)
    })
    const receipt = timeline.sendObserved('own Message', observer)
    if (receipt.status !== 'queued') throw new Error('Send was rejected')
    const request = requests.at(-1)!
    const message = { ...record(nextId + 1), sender: 'me', client_message_id: receipt.client_message_id }
    return {
      send, observer, message,
      get placement() { return placement },
      dispose() { send.dispose(); receipt.dispose() },
      ack() { request.resolve(ok(message)) },
    }
  }

  return { ...viewport, client, timeline, submit }
}

it('disposes an awaiting send before confirmation', async () => {
  const { controller, root, emit, submit, requestFrame } = await sendFixture()
  root.scrollTop = 799
  emit('scroll')
  const pending = submit()
  const cause: ViewportRowCause = { kind: 'send', send: pending.send, pending: false }
  expect(pending.observer.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting'])
  expect(controller.followsBatch([cause])).toBe(true)

  pending.dispose()

  expect(controller.followsBatch([cause])).toBe(false)
  expect(controller.followsBatch([cause, { kind: 'live' }])).toBe(true)
  expect(pending.send.claimAdmission()).toBeNull()
  expect(pending.observer).toHaveBeenCalledTimes(1)
  expect(requestFrame).not.toHaveBeenCalled()
  expect(root.scrollTo).not.toHaveBeenCalled()
})

it('disposes a timed-out send without a terminal transition', async () => {
  const { controller, root, submit, requestFrame } = await sendFixture()
  const pending = submit()
  await vi.advanceTimersByTimeAsync(timeoutMs)
  expect(pending.observer.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'unknown'])
  expect(pending.send.active).toBe(true)

  pending.dispose()

  expect(pending.send.active).toBe(false)
  expect(pending.send.claimAdmission()).toBeNull()
  expect(controller.pinned).toBe(false)
  expect(pending.observer).toHaveBeenCalledTimes(2)
  expect(requestFrame).not.toHaveBeenCalled()
  expect(root.scrollTo).not.toHaveBeenCalled()
})

it('ignores a late ACK published after disposal', async () => {
  const { controller, root, doc, onGeometry, submit, timeline, requestFrame } = await sendFixture()
  const pending = submit()
  await vi.advanceTimersByTimeAsync(timeoutMs)
  expect(pending.observer.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'unknown'])
  pending.ack() // Resolve the held POST. Its continuation runs after the synchronous disposal.
  pending.dispose()
  const before = controller.snapshot()
  const focus = doc.activeElement
  onGeometry.mockClear()
  await flush()
  await vi.advanceTimersByTimeAsync(32)

  expect(timeline.get().messages).toContainEqual(pending.message)
  expect(pending.observer).toHaveBeenCalledTimes(2)
  expect(pending.send.claimAdmission()).toBeNull()
  expect(controller.snapshot()).toEqual(before)
  expect(controller.placingBottom).toBe(false)
  expect(controller.pinned).toBe(false)
  expect(doc.activeElement).toBe(focus)
  expect(root.scrollTop).toBe(200)
  expect(root.scrollTo).not.toHaveBeenCalled()
  expect(requestFrame).not.toHaveBeenCalled()
  expect(onGeometry).not.toHaveBeenCalled()
})

it('releases all viewport send claims on Channel unwatch', async () => {
  const { controller, root, client, submit, requestFrame, cancelFrame, addChild } = await sendFixture()
  const admitted = submit()
  const awaiting = submit()
  admitted.ack()
  await flush()
  const ticket = admitted.placement!
  expect(controller.placingBottom).toBe(true)
  expect(controller.pinned).toBe(true)
  const node = addChild()
  let mounted = false
  const mount = vi.fn(() => { mounted = true })
  const reveal = controller.reveal(ticket, {
    mount,
    find: () => mounted ? node as unknown as HTMLElement : null,
    afterUpdate: async () => {},
  }, true)
  await Promise.resolve()
  expect(requestFrame).toHaveBeenCalledTimes(2)

  controller.disposeSends()
  await client.unwatch('A')

  expect(controller.placingBottom).toBe(false)
  expect(controller.pinned).toBe(false)
  expect(admitted.send.active).toBe(false)
  expect(awaiting.send.active).toBe(false)
  expect(controller.placeBottom(ticket)).toBe(false)
  expect(cancelFrame.mock.calls).toEqual(requestFrame.mock.results.map(({ value }) => [value]))
  awaiting.ack()
  await vi.advanceTimersByTimeAsync(32)
  await reveal
  expect(admitted.observer.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting', 'admitted'])
  expect(awaiting.observer.mock.calls.map(([delta]) => delta.admission)).toEqual(['awaiting'])
  expect(requestFrame).toHaveBeenCalledTimes(2)
  expect(mount).toHaveBeenCalledTimes(1)
  expect(node.focus).not.toHaveBeenCalled()
  expect(root.scrollTo).not.toHaveBeenCalled()
})

it('releases only the disposed send before or after placement is scheduled', async () => {
  for (const ready of [false, true]) {
    const { controller, root } = viewportFixture()
    const send = controller.beginSend()
    const other = controller.beginSend()
    const ticket = send.claimAdmission()!
    if (ready) expect(controller.placeBottom(ticket)).toBe(true)

    send.dispose()
    send.dispose()

    expect(other.active).toBe(true)
    expect(controller.pinned).toBe(false)
    expect(controller.placeBottom(ticket)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(32)
    expect(root.scrollTo).not.toHaveBeenCalled()
  }
})

it('keeps a later ordinary follow when disposing a settled send', async () => {
  const { controller, root } = viewportFixture()
  const send = controller.beginSend()
  const admission = send.claimAdmission()!
  expect(controller.placeBottom(admission)).toBe(true)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(800)
  expect(controller.placingBottom).toBe(false)

  root.scrollHeight += 40
  expect(controller.placeBottom(controller.snapshot())).toBe(true)
  send.dispose()

  expect(controller.write(admission, 0)).toBe(false)
  expect(controller.placingBottom).toBe(true)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(840)
})

it('retires send interest on detach, reattach, or a visit or target change', () => {
  for (const retire of ['detach', 'reattach', 'visit', 'target']) {
    const { controller, element, root, visit, detach } = viewportFixture()
    const send = controller.beginSend()
    const ticket = send.claimAdmission()!
    expect(controller.placeBottom(ticket)).toBe(true)
    if (retire === 'detach') detach()
    if (retire === 'reattach') controller.attach(element)
    if (retire === 'visit') controller.setVisit(Symbol(), ticket.target)
    if (retire === 'target') controller.setVisit(visit, 'other target')

    expect(send.active, retire).toBe(false)
    expect(controller.placeBottom(ticket)).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    expect(root.scrollTo).not.toHaveBeenCalled()
  }
})
