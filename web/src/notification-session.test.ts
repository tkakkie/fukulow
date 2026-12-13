import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fakeNetwork, ok, settle } from './adapter-test-helpers.svelte'
import { createAuth, type AuthDeps } from './auth.svelte'
import { identity, member } from './auth-test-helpers'
import { channelsAdapter } from './channels.svelte'
import { createDesktopNotifications } from './desktop-notifications'
import { getMe, listChannelEvents, listMessages, type ChannelEventPage, type MessagePage, type Result } from './api'
import { browserNotifications, create, eventPage, history, listRow, mentioned } from './notification-test-helpers'
import { createSession, type SessionOptions } from './session'
import { syncAdapter } from './sync.svelte'
import { deferred } from './topic-test-helpers'
import { topicsAdapter } from './topics.svelte'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const sessionTag = 'page-session'
const replacementTag = 'another-session'
const settleNotifications = () => vi.advanceTimersByTimeAsync(200)

const reply = (data: unknown, tag?: string) => vi.fn<typeof fetch>(async () => Response.json(data, {
  headers: tag === undefined ? {} : { 'X-Fukulow-Session-Tag': tag },
}))

function setup(organizationId = 'o') {
  const net = fakeNetwork()
  const options = net.options()
  options.sync!.random = () => 0
  const placement = vi.spyOn(options.sectionsApi!, 'placement')
  const rows = [listRow('A', 0)]
  let listTag = sessionTag
  options.channelsApi!.listChannels = async () => ({
    ...ok({ history_generation: history, channels: rows.map(row => ({ ...row })) }), sessionTag: listTag,
  })
  const pendingEvents = deferred<Result<ChannelEventPage>>()
  const pendingClick = deferred<Result<MessagePage>>()
  const readEvents = vi.fn<NonNullable<NonNullable<typeof options.sync>['api']>['listChannelEvents']>(() => pendingEvents.promise)
  options.sync!.api!.listChannelEvents = readEvents
  const readMessage = vi.fn(() => pendingClick.promise)
  const readHistory = options.sync!.api!.listMessages
  options.sync!.api!.listMessages = (channel, query) => query?.after_seq !== undefined ? readMessage() : readHistory(channel, query)
  const onEnded = vi.fn()
  const navigate = vi.fn()
  const sessionFetch = reply(identity('me'), sessionTag)
  function start(notifications: SessionOptions['notifications'], signal?: AbortSignal) {
    return createSession({ ...options, selfId: 'me', organizationId, onEnded, accountSignal: signal,
      notifications: notifications && { ...notifications, readSession: signal => getMe(sessionFetch, signal) } })
  }
  return { net, placement, readEvents, pendingEvents, readMessage, pendingClick, onEnded, navigate, start, sessionFetch,
    async ready(confirm = true) {
      net.socket.onReady()
      net.event({ type: 'activity_ready' })
      await settle()
      await vi.advanceTimersByTimeAsync(201)
      expect(net.subscribeCount('A')).toBe(1)
      if (confirm) net.subscribed('A', 0)
    },
    async advanceBaseline(session: ReturnType<typeof createSession>, w: number, tag = sessionTag, wait = 1200) {
      listTag = tag
      rows[0] = listRow('A', w, { mention_unread_count: 1 })
      await session.channels.load()
      await vi.advanceTimersByTimeAsync(wait)
    },
  }
}

async function active(confirm = true, enabled = true) {
  const browser = browserNotifications()
  const account = createDesktopNotifications()
  account.startSession(sessionTag)
  const c = setup()
  if (enabled) await account.setEnabled(true)
  const session = c.start({ account, navigate: c.navigate })
  await c.ready(confirm)
  return { ...c, ...browser, account, session }
}

it('uses only post-subscribed live frames and never notifies from subscription replay', async () => {
  const c = await active(false)
  c.net.event(create(mentioned(1)))
  c.net.subscribed('A', 1)
  expect(c.shown).toHaveLength(0)
  c.net.event(create(mentioned(2)))
  c.net.event(create(mentioned(2)))
  await settleNotifications()
  expect(c.shown).toHaveLength(1)
  c.session.close()
})

it('coalesces a live notification burst into one fresh Session check and shows after a match', async () => {
  const c = await active()
  const pending = deferred<Response>()
  c.sessionFetch.mockReturnValueOnce(pending.promise)
  c.net.event(create(mentioned(1)))
  c.net.event(create(mentioned(2)))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledExactlyOnceWith('/api/v1/me', expect.objectContaining({
    cache: 'no-store', credentials: 'same-origin',
  }))
  expect(c.shown).toHaveLength(0)
  pending.resolve(Response.json(identity('me'), { headers: { 'X-Fukulow-Session-Tag': sessionTag } }))
  await settle()
  expect(c.shown).toHaveLength(2)
  c.net.event(create(mentioned(3)))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledTimes(2)
  expect(c.shown).toHaveLength(3)
  c.session.close()
})

it('shows a ready batch after one Session check when a newer baseline needs a drain', async () => {
  const c = await active()
  const pending = deferred<Response>()
  c.sessionFetch.mockReturnValueOnce(pending.promise)
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledOnce()

  await c.advanceBaseline(c.session, 2, sessionTag, 0)
  expect(c.readEvents).not.toHaveBeenCalled()
  pending.resolve(await reply(identity('me'), sessionTag)('/api/v1/me'))
  await settle()
  expect(c.shown.map(n => n.data.messageId)).toEqual([mentioned(1).id])

  c.pendingEvents.resolve({ ...ok(eventPage([create(mentioned(2, 'A', { mentions: [] }))])), sessionTag })
  await vi.advanceTimersByTimeAsync(1400)
  expect(c.readEvents).toHaveBeenCalledOnce()
  expect(c.sessionFetch).toHaveBeenCalledOnce()
  expect(c.shown).toHaveLength(1)
  c.session.close()
})

it('starts a drain during a pending Session check and restages its batch while the drain is active', async () => {
  const c = await active()
  const pending = deferred<Response>()
  c.sessionFetch.mockReturnValueOnce(pending.promise)
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledOnce()

  await c.advanceBaseline(c.session, 2)
  expect(c.readEvents).toHaveBeenCalledOnce()
  pending.resolve(await reply(identity('me'), sessionTag)('/api/v1/me'))
  await settle()
  expect(c.shown).toHaveLength(0)

  c.pendingEvents.resolve(taggedEvents(1, 2))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledTimes(2)
  expect(c.shown.map(n => n.data.messageId)).toEqual([mentioned(1).id, mentioned(2).id])
  c.session.close()
})

it('waits to check the Session if the Channel starts draining before the check begins', async () => {
  const c = await active()
  for (let w = 1; w <= 8; w++) await c.advanceBaseline(c.session, w, sessionTag, w === 8 ? 900 : 1000)
  for (let seq = 1; seq < 8; seq++) c.net.event(create(mentioned(seq, 'A', { mentions: [] })))
  c.net.event(create(mentioned(8)))
  // Live coverage stages the batch 100 ms before the drain reaches its maximum wait.
  await c.advanceBaseline(c.session, 9, sessionTag, 100)
  expect(c.readEvents).toHaveBeenCalledOnce()
  await settleNotifications()
  expect(c.sessionFetch).not.toHaveBeenCalled()
  expect(c.shown).toHaveLength(0)

  c.pendingEvents.resolve(taggedEvents(8, 9))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledOnce()
  expect(c.shown.map(n => n.data.messageId)).toEqual([mentioned(8).id, mentioned(9).id])
  c.session.close()
})

it.each([replacementTag, undefined])('a live frame with current Session tag %s closes old notifications and turns opt-in off', async tag => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.shown).toHaveLength(1)
  c.sessionFetch.mockImplementationOnce(reply(identity('next'), tag))
  c.net.event(create(mentioned(2)))
  await settleNotifications()
  expect(c.shown).toHaveLength(1)
  expect(c.shown[0].close).toHaveBeenCalledOnce()
  expect(c.account.get()).toBe('off')
  expect(c.onEnded).not.toHaveBeenCalled()
  c.session.close()
})

it('drops a timed-out Session check and checks the queued live notification', async () => {
  const c = await active()
  const pending = deferred<Response>()
  c.sessionFetch.mockReturnValueOnce(pending.promise)
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  c.net.event(create(mentioned(2)))
  await vi.advanceTimersByTimeAsync(10_500)
  expect(c.sessionFetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(c.sessionFetch).toHaveBeenCalledTimes(2)
  pending.resolve(Response.json(identity('me'), { headers: { 'X-Fukulow-Session-Tag': sessionTag } }))
  await settle()
  expect(c.shown.map(notification => notification.data.messageId)).toEqual([mentioned(1).id, mentioned(2).id])
  expect(c.account.get()).toBe('on')
  c.session.close()
})

it('rechecks the current Session before showing from an in-flight events page carrying the old tag', async () => {
  const c = await active()
  await c.advanceBaseline(c.session, 2)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.sessionFetch).not.toHaveBeenCalled()
  c.sessionFetch.mockImplementationOnce(reply(identity('next'), replacementTag))
  c.pendingEvents.resolve(taggedEvents(0, 2))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledOnce()
  expect(c.shown).toHaveLength(0)
  expect(c.account.get()).toBe('off')
  c.session.close()
})

function taggedEvents(after: number, count: number) {
  const last = Math.min(after + 50, count)
  const events = Array.from({ length: last - after }, (_, i) => create(mentioned(after + i + 1)))
  return { ...ok(eventPage(events, last < count)), sessionTag }
}

it.each([200, 201, 1000])('delivers all %i Creates after contiguous pages and one fresh Session check', async count => {
  const c = await active()
  c.readEvents.mockImplementation(async (_id, query) => taggedEvents(query!.after_seq!, count))
  await c.advanceBaseline(c.session, count)
  expect(c.readEvents.mock.calls.map(([, query]) => [query!.after_seq, query!.limit]))
    .toEqual(Array.from({ length: Math.ceil(count / 50) }, (_, i) => [i * 50, 50]))
  expect(c.sessionFetch).not.toHaveBeenCalled()
  expect(c.shown).toHaveLength(0)
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledOnce()
  expect(c.shown.map(n => n.data.messageId)).toEqual(Array.from({ length: count }, (_, i) => mentioned(i + 1).id))
  c.session.close()
})

it('aggregates 200 Creates across watermark waves and deduplicates live overlap', async () => {
  const c = await active()
  let count = 0
  c.readEvents.mockImplementation(async (_id, query) => taggedEvents(query!.after_seq!, count))
  for (let wave = 1; wave <= 16; wave++) {
    count = Math.floor(wave * 200 / 16)
    await c.advanceBaseline(c.session, count, sessionTag, 450)
  }
  expect(c.readEvents).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(750)
  expect(c.readEvents).toHaveBeenCalledTimes(4)
  await settleNotifications()
  c.net.event(create(mentioned(200)))
  await settleNotifications()
  expect(c.sessionFetch).toHaveBeenCalledOnce()
  expect(c.shown.map(n => n.data.messageId)).toEqual(Array.from({ length: 200 }, (_, i) => mentioned(i + 1).id))
  c.session.close()
})

it('starts a drain within the maximum wait when demand keeps advancing', async () => {
  const c = await active()
  let count = 0
  c.readEvents.mockImplementation(async (_id, query) => taggedEvents(query!.after_seq!, count))
  for (let wave = 1; wave <= 8; wave++) {
    count = wave
    await c.advanceBaseline(c.session, count, sessionTag, wave === 8 ? 999 : 1000)
  }
  expect(c.readEvents).not.toHaveBeenCalled()
  expect(c.shown).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(201)
  expect(c.readEvents).toHaveBeenCalledOnce()
  expect(c.sessionFetch).toHaveBeenCalledOnce()
  expect(c.shown).toHaveLength(8)
  c.session.close()
})

it.each([
  ['Session ends', 401, undefined],
  ['Member removed', 404, 'organization_unavailable'],
  ['Channel access lost', 404, 'channel not found'],
] as const)('discards all staged notifications when %s during a drain', async (_name, status, error) => {
  const c = await active()
  c.readEvents.mockResolvedValueOnce(taggedEvents(0, 51))
  await c.advanceBaseline(c.session, 51)
  expect(c.readEvents).toHaveBeenCalledTimes(2)
  expect(c.shown).toHaveLength(0)
  c.pendingEvents.resolve({ ok: false, kind: 'http', status, error })
  await settleNotifications()
  expect(c.sessionFetch).not.toHaveBeenCalled()
  expect(c.shown).toHaveLength(0)
  c.session.close()
})

it('makes zero notification reads while OFF despite eligible list and live demand', async () => {
  const c = await active(true, false)
  await c.advanceBaseline(c.session, 200)
  c.net.event(create(mentioned(1)))
  await vi.advanceTimersByTimeAsync(10_000)
  expect(c.readEvents).not.toHaveBeenCalled()
  expect(c.sessionFetch).not.toHaveBeenCalled()
  expect(c.shown).toHaveLength(0)
  c.session.close()
})

it('C8 clamp closes the Channel notification and fences late event results', async () => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  c.net.event(create(mentioned(2)))
  await settleNotifications()
  await c.advanceBaseline(c.session, 3)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.net.socket.onClose(1001)
  await vi.advanceTimersByTimeAsync(500)
  expect(c.net.sockets).toHaveLength(2)
  c.net.socket.onReady()
  c.net.event({ type: 'activity_ready' })
  expect(c.net.socket.sent).toContainEqual({ type: 'subscribe', channel_id: 'A', after_seq: 2, history_generation: history })
  c.net.subscribed('A', 1)
  expect(c.shown.every(n => n.close.mock.calls.length === 1)).toBe(true)
  c.pendingEvents.resolve({ ...ok(eventPage([create(mentioned(3))])), sessionTag })
  await settle()
  expect(c.shown).toHaveLength(2)
  c.session.close()
})

it.each([
  ['channel_access_revoked', (c: Awaited<ReturnType<typeof active>>) => c.net.event({ type: 'channel_access_revoked', channel_id: 'A' })],
  ['channel_access_lost', (c: Awaited<ReturnType<typeof active>>) => c.net.event({ type: 'channel_access_lost', channel_id: 'A' })],
  ['ambiguous channel_not_found', async (c: Awaited<ReturnType<typeof active>>) => {
    const socket = c.net.socket
    await c.session.sync.unwatch('A')
    await c.session.sync.watch('A')
    expect(c.net.subscribeCount('A')).toBe(2)
    c.net.event({ type: 'error', channel_id: 'A', code: 'channel_not_found' })
    expect(socket.closed).toBe(true)
    expect(c.session.sync.get().channels.A.state).not.toBe('unavailable')
  }],
  ['placement 404', async (c: Awaited<ReturnType<typeof active>>) => {
    const denial = { ok: false, kind: 'http', status: 404, error: 'channel not found' } as const
    c.placement.mockResolvedValueOnce(denial)
    await expect(c.session.sections.placement('A')).resolves.toEqual(denial)
    expect(c.session.sync.get().channels.A.state).toBe('ready')
  }],
  ['history_generation_changed', (c: Awaited<ReturnType<typeof active>>) => c.net.event({ type: 'error', code: 'history_generation_changed', channel_id: 'A' })],
  ['4001', (c: Awaited<ReturnType<typeof active>>) => c.net.socket.onClose(4001)],
  ['4003', (c: Awaited<ReturnType<typeof active>>) => c.net.socket.onClose(4003)],
])('%s closes notifications and fences late reads', async (_name, lose) => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  c.net.event(create(mentioned(2)))
  await settleNotifications()
  expect(c.shown).toHaveLength(2)
  c.shown[0].onclick?.()
  expect(c.readMessage).toHaveBeenCalledOnce()
  await c.advanceBaseline(c.session, 3)
  expect(c.readEvents).toHaveBeenCalledOnce()
  await lose(c)
  expect(c.shown[1].close).toHaveBeenCalledOnce()
  c.pendingEvents.resolve({ ...ok(eventPage([create(mentioned(3))])), sessionTag })
  c.pendingClick.resolve({ ...ok({ history_generation: history, messages: [mentioned(1)], has_more: false, as_of_seq: 3, observed_seq: 3 }), sessionTag })
  await settle()
  expect(c.shown).toHaveLength(2)
  expect(c.navigate).not.toHaveBeenCalled()
  if (_name === '4001') expect(c.account.get()).toBe('off')
  else expect(c.account.get()).toBe('on')
  c.session.close()
})

it.each([
  ['Session', 'sessionId', 'other-session'],
  ['Organization', 'organizationId', 'other-organization'],
] as const)('a notification click with another %s in data only focuses the page', async (_scope, field, value) => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.shown).toHaveLength(1)
  c.shown[0].data[field] = value
  c.shown[0].onclick?.()
  await settle()
  expect(c.focus).toHaveBeenCalledOnce()
  expect(c.readMessage).not.toHaveBeenCalled()
  expect(c.navigate).not.toHaveBeenCalled()
  c.session.close()
})

const readDenials = [
  ['401', 401, undefined],
  ['organization_unavailable', 404, 'organization_unavailable'],
  ['Channel 404', 404, 'channel not found'],
  ['history_generation_changed 409', 409, 'history_generation_changed'],
] as const

it.each(readDenials)('%s from the notification read closes its scope and fences pending click authorization', async (_name, status, error) => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  c.net.event(create(mentioned(2)))
  await settleNotifications()
  expect(c.shown).toHaveLength(2)
  c.shown[0].onclick?.()
  await c.advanceBaseline(c.session, 3)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.pendingEvents.resolve({ ok: false, kind: 'http', status, error })
  await settle()
  expect(c.shown[1].close).toHaveBeenCalledOnce()
  c.pendingClick.resolve({ ...ok({ history_generation: history, messages: [mentioned(1)], has_more: false, as_of_seq: 3, observed_seq: 3 }), sessionTag })
  await settle()
  expect(c.shown).toHaveLength(2)
  expect(c.navigate).not.toHaveBeenCalled()
  if (status === 401) {
    expect(c.onEnded).toHaveBeenCalledOnce()
    expect(c.account.get()).toBe('off')
  } else if (error === 'organization_unavailable') {
    expect(c.session.sync.get().organization).toBe('unavailable')
  }
  c.session.close()
})

it.each([replacementTag, undefined])('a notification read with Session tag %s closes the old notification and turns opt-in off', async tag => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.shown).toHaveLength(1)
  await c.advanceBaseline(c.session, 2)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.pendingEvents.resolve(await listChannelEvents('o', 'A', { after_seq: 1 }, reply(eventPage([create(mentioned(2))]), tag)))
  await settle()
  expect(c.shown[0].close).toHaveBeenCalledOnce()
  expect(c.account.get()).toBe('off')
  await c.account.setEnabled(true)
  expect(c.account.get()).toBe('off')
  c.session.close()
})

it('discards a late events page with a different Session tag', async () => {
  const c = await active()
  await c.advanceBaseline(c.session, 2)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.shown).toHaveLength(0)
  c.pendingEvents.resolve(await listChannelEvents('o', 'A', { after_seq: 0 }, reply(eventPage([
    create(mentioned(1)), create(mentioned(2)),
  ]), replacementTag)))
  await settle()
  expect(c.shown).toHaveLength(0)
  expect(c.account.get()).toBe('off')
  c.session.close()
})

it('refuses a notification list baseline with a different Session tag', async () => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(c.shown).toHaveLength(1)
  await c.advanceBaseline(c.session, 2, replacementTag)
  expect(c.shown[0].close).toHaveBeenCalledOnce()
  expect(c.account.get()).toBe('off')
  expect(c.readEvents).not.toHaveBeenCalled()
  c.session.close()
})

it('opens nothing when a notification click reads a different Session tag', async () => {
  const c = await active()
  c.net.event(create(mentioned(1)))
  await settleNotifications()
  c.shown[0].onclick?.()
  expect(c.readMessage).toHaveBeenCalledOnce()
  c.pendingClick.resolve(await listMessages('o', 'A', {}, reply({
    history_generation: history, messages: [mentioned(1)], has_more: false, as_of_seq: 1, observed_seq: 1,
  }, replacementTag)))
  await settle()
  expect(c.navigate).not.toHaveBeenCalled()
  expect(c.account.get()).toBe('off')
  c.session.close()
})

it('delivers and opens a notification after same-tag events and click reads', async () => {
  const c = await active()
  await c.advanceBaseline(c.session, 1)
  expect(c.readEvents).toHaveBeenCalledOnce()
  c.pendingEvents.resolve(await listChannelEvents('o', 'A', { after_seq: 0 }, reply(eventPage([create(mentioned(1))]), sessionTag)))
  await settleNotifications()
  expect(c.shown).toHaveLength(1)
  c.shown[0].onclick?.()
  expect(c.readMessage).toHaveBeenCalledOnce()
  c.pendingClick.resolve(await listMessages('o', 'A', {}, reply({
    history_generation: history, messages: [mentioned(1, 'A', { topic_id: 'topic' })],
    has_more: false, as_of_seq: 1, observed_seq: 1,
  }, sessionTag)))
  await settle()
  expect(c.navigate).toHaveBeenCalledExactlyOnceWith('A', 'topic')
  expect(c.account.get()).toBe('on')
  c.session.close()
})

it('Organization switching closes old notifications, keeps opt-in and ignores late data from the old Organization', async () => {
  const old = await active()
  old.net.event(create(mentioned(1)))
  await settleNotifications()
  await old.advanceBaseline(old.session, 2)
  expect(old.readEvents).toHaveBeenCalledOnce()
  old.session.close()
  const next = setup('o2')
  const nextSession = next.start({ account: old.account, navigate: next.navigate })
  await next.ready()
  old.pendingEvents.resolve({ ...ok(eventPage([create(mentioned(2))])), sessionTag })
  await settle()
  expect(old.shown).toHaveLength(1)
  expect(old.shown[0].close).toHaveBeenCalledOnce()
  expect(old.account.get()).toBe('on')
  next.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(old.shown.map(n => n.data.organizationId)).toEqual(['o', 'o2'])
  nextSession.close()
})

it.each([false, true])('a retired notification read follows C6 only for the same Account Session (replaced=%s)', async replaced => {
  const browser = browserNotifications()
  const old = setup()
  const account = createDesktopNotifications()
  account.startSession(sessionTag)
  const oldAccount = new AbortController()
  await account.setEnabled(true)
  const oldSession = old.start({ account, navigate: old.navigate }, oldAccount.signal)
  await old.ready()
  await old.advanceBaseline(oldSession, 1)
  expect(old.readEvents).toHaveBeenCalledOnce()
  oldSession.close()
  if (replaced) {
    account.startSession(sessionTag)
    oldAccount.abort()
    await account.setEnabled(true)
  }
  const next = setup('o2')
  const newSession = next.start({ account, navigate: next.navigate })
  await next.ready()
  next.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(browser.shown).toHaveLength(1)
  old.pendingEvents.resolve({ ok: false, kind: 'http', status: 401 })
  await settle()
  expect(old.onEnded).toHaveBeenCalledTimes(replaced ? 0 : 1)
  expect(browser.shown[0].close).toHaveBeenCalledTimes(replaced ? 0 : 1)
  expect(account.get()).toBe(replaced ? 'on' : 'off')
  newSession.close()
})

it('turns notifications off on sign-out and on Account Session replacement', async () => {
  const browser = browserNotifications()
  const first = setup(), second = setup()
  let network = first
  const started: ReturnType<typeof createSession>[] = []
  const signOut = deferred<boolean>()
  const deps: AuthDeps = {
    restore: async () => ({ screen: 'app', identity: identity('me'), sessionTag }),
    signIn: async () => ok({ identity: identity('next'), expires_in: 100, session_tag: sessionTag }),
    setupAndSignIn: vi.fn(),
    signOut: () => signOut.promise,
    getOrganization: async () => ok(member('me')),
    openSession(_self, _ended, _org, _drafts, _identity, _role, signal, _capability, _initial, selection) {
      const session = network.start(selection?.notifications, signal)
      started.push(session)
      return { close: session.close, channels: channelsAdapter(session.channels, session.channelCreation),
        sync: syncAdapter(session.sync), topics: id => topicsAdapter(session.topics, id) }
    },
  }
  const auth = createAuth(deps)
  await auth.load()
  await auth.notifications.setEnabled(true)
  await first.ready()
  first.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(browser.shown).toHaveLength(1)
  network = second
  await auth.submitSignIn('next@example.com', 'test')
  expect(auth.notifications.state).toBe('off')
  expect(browser.shown[0].close).toHaveBeenCalledOnce()
  await auth.notifications.setEnabled(true)
  await second.ready()
  second.net.event(create(mentioned(1)))
  await settleNotifications()
  expect(browser.shown).toHaveLength(2)
  const ended = auth.signOut()
  expect(auth.notifications.state).toBe('off')
  expect(browser.shown[1].close).toHaveBeenCalledOnce()
  signOut.resolve(true)
  expect(await ended).toBe(true)
  expect(auth.view.screen).toBe('signin')
  for (const session of started) session.close()
})
