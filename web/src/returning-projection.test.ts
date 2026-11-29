import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Channel, Result, TimelinePage } from './api'
import { createActivity } from './activity'
import { dm } from './dm-test-helpers'
import { createSession } from './session'
import { flush } from './sync-test-helpers'
import { deferred, msg, ok, summary, topicClient } from './topic-test-helpers'

const generation = '00000000-0000-4000-8000-000000000515'
const nextGeneration = '00000000-0000-4000-8000-000000000516'

const publicChannel = (id: string, visibility: 'public' | 'private' = 'public'): Channel => ({
  id,
  kind: 'channel',
  archived: false,
  name: id,
  visibility,
  capabilities: {
    can_add_members: { allowed: false },
    can_remove_members: { allowed: false },
    can_manage_managers: { allowed: false },
    can_leave: { allowed: true },
    can_rename: { allowed: false },
    can_archive: { allowed: false },
  },
})

const dmRow = (id: string) => dm(id, { history_generation: generation, as_of_seq: 5, read_seq: 5, main_unread_count: 0, unread_count: 0 })
const ordinaryClient = (activity?: ReturnType<typeof createActivity>) => topicClient(activity, undefined, () => true)

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('overlaps returning Channel first projection read with subscribe and publishes only after matching subscription confirms', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const overlapped = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(overlapped.promise)
    const callsBeforeReturn = c.topicsApi.listTimeline.mock.calls.length

    await c.sync.watch('A')
    await flush()

    // Projection read started immediately alongside subscribe, before subscribed arrives.
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.sync.get().channels.A.subscription?.confirmed).toBe(false)
    expect(c.topics.get('A').main.loading).toBe(true)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Response arrives BEFORE subscription confirms: it must be held, never published.
    overlapped.resolve(ok({
      history_generation: generation,
      as_of_seq: 20,
      has_more: true,
      items: [
        { kind: 'message', message: { ...msg(18), body: 'returning-body' } },
        { kind: 'topic', topic: summary('T2', 20, 2) },
      ],
    }))
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c.topics.get('A').main.loading).toBe(true)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'returning-body')).toBe(false)
    expect(c.topics.get('A').topics.some(t => t.topicId === 'T2')).toBe(false)

    // Calling loadMain while held awaits the overlap without issuing a duplicate request.
    const loadMainPromise = c.topics.loadMain('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

    // Matching subscription confirms access -> held page publishes immediately.
    c.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 20,
    })
    expect(await loadMainPromise).toBe(true)
    await flush()

    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.asOfSeq).toBe(20)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'returning-body')).toBe(true)
    expect(c.topics.get('A').topics.some(t => t.topicId === 'T2')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('publishes immediately when subscription confirms before the overlapped read resolves', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const overlapped = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(overlapped.promise)
    const callsBeforeReturn = c.topicsApi.listTimeline.mock.calls.length

    await c.sync.watch('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

    // Subscription confirms first; replay event 11 arrives before caught_up_seq.
    c.event(11)
    c.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 11,
    })
    await flush()
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c.topics.get('A').main.loading).toBe(true)

    // Overlapped read resolves after confirmation and merges replay suffix 11 cleanly.
    overlapped.resolve(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'base-9' } }],
    }))
    await flush()

    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.asOfSeq).toBe(10)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([9, 11])
  } finally {
    await c.sync.close()
  }
})

it('sends no extra request when a Channel has no retained cursor', async () => {
  const c = ordinaryClient()
  try {
    await c.sync.start()
    c.handlers[0].onReady()
    const callsBefore = c.topicsApi.listTimeline.mock.calls.length

    await c.sync.watch('A')
    await flush()
    // Exactly one bootstrap read, no duplicate overlapped read.
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBefore + 1)
    expect(c.sync.get().channels.A.cursor).toBe(10)
  } finally {
    await c.sync.close()
  }
})

it('falls back to the normal read on a transient miss or snapshot_expired during the overlap', async () => {
  for (const failure of [
    { ok: false, kind: 'network' } as const,
    { ok: false, kind: 'http', status: 409, error: 'snapshot_expired' } as const,
  ]) {
    const c = ordinaryClient()
    try {
      await c.boot()
      await c.sync.unwatch('A')

      const missed = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline
        .mockReturnValueOnce(missed.promise)
        .mockResolvedValueOnce(ok({
          history_generation: generation,
          as_of_seq: 10,
          has_more: false,
          items: [{ kind: 'message', message: { ...msg(15), body: 'fallback-ok' } }],
        }))

      await c.sync.watch('A')
      await flush()
      missed.resolve(failure)
      await flush()

      // Still waiting for subscription confirmation before fallback runs.
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

      c.handlers[0].onEvent({
        history_generation: generation,
        type: 'subscribed',
        channel_id: 'A',
        caught_up_seq: 10,
      })
      await flush()

      expect(c.topics.get('A').main.asOfSeq).toBe(10)
      expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'fallback-ok')).toBe(true)
    } finally {
      await c.sync.close()
    }
  }
})

it('drops the held page on scope change to a Topic view and never publishes it', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const overlapped = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(overlapped.promise)
    await c.sync.watch('A')
    await flush()

    overlapped.resolve(ok({
      history_generation: generation,
      as_of_seq: 20,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(19), body: 'held-main' } }],
    }))
    await flush()

    // User changes scope to Topic T before subscribed confirms.
    await c.topics.loadTopic('A', 'T')
    c.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 20,
    })
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'held-main')).toBe(false)
  } finally {
    await c.sync.close()
  }
})

it('drops the held page on a newer selection and ties each read strictly to its subscription generation', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const firstOverlap = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(firstOverlap.promise)
    await c.sync.watch('A')
    await flush()

    // Switch away to Channel B (newer selection), then back to A (new subscription generation).
    await c.sync.unwatch('A')
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      history_generation: generation,
      as_of_seq: 5,
      has_more: false,
      items: [],
    }))
    await c.sync.watch('B')
    await flush()
    await c.sync.unwatch('B')

    const secondOverlap = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(secondOverlap.promise)
    await c.sync.watch('A')
    await flush()

    // FIFO socket attribution: first subscribed pairs with the unwatched subscribe #1, second confirms subscribe #2.
    c.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 20,
    })
    c.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 20,
    })
    await flush()

    firstOverlap.resolve(ok({
      history_generation: generation,
      as_of_seq: 15,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(15), body: 'stale-sub-1' } }],
    }))
    await flush()

    // Older subscription's response MUST NOT be published under subscription #2.
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'stale-sub-1')).toBe(false)

    secondOverlap.resolve(ok({
      history_generation: generation,
      as_of_seq: 20,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(20), body: 'fresh-sub-2' } }],
    }))
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBe(20)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'fresh-sub-2')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('drops the held page on history_generation change (C8) and tombstone arrival', async () => {
  // 1) History generation conflict during overlap triggers C8 reset and discards held page.
  const c1 = ordinaryClient()
  try {
    await c1.boot()
    await c1.sync.unwatch('A')

    const staleGen = deferred<Result<TimelinePage>>()
    const postReset = deferred<Result<TimelinePage>>()
    c1.topicsApi.listTimeline
      .mockReturnValueOnce(staleGen.promise)
      .mockReturnValueOnce(postReset.promise)
    await c1.sync.watch('A')
    await flush()

    staleGen.resolve(ok({
      history_generation: nextGeneration,
      as_of_seq: 20,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(20), body: 'wrong-gen' } }],
    }))
    await flush()

    expect(c1.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c1.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'wrong-gen')).toBe(false)
  } finally {
    await c1.sync.close()
  }

  // 2) Tombstone arriving during overlap discards held page and falls back to fresh read on confirmation.
  const c2 = ordinaryClient()
  try {
    await c2.boot()
    await c2.sync.unwatch('A')

    const preTombstone = deferred<Result<TimelinePage>>()
    c2.topicsApi.listTimeline
      .mockReturnValueOnce(preTombstone.promise)
      .mockResolvedValueOnce(ok({
        history_generation: generation,
        as_of_seq: 12,
        has_more: false,
        items: [{ kind: 'message', message: { ...msg(11), body: '', deleted: true, version: 12 } }],
      }))
    await c2.sync.watch('A')
    await flush()

    preTombstone.resolve(ok({
      history_generation: generation,
      as_of_seq: 11,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(11), body: 'deleted-secret', version: 11 } }],
    }))
    await flush()

    // Tombstone arrives in replay before subscribed.
    c2.handlers[0].onEvent({
      type: 'message',
      kind: 'create',
      seq: 11,
      message: { ...msg(11), body: '', deleted: true, version: 12 },
    })
    c2.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 11,
    })
    await flush()

    expect(c2.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'deleted-secret')).toBe(false)
  } finally {
    await c2.sync.close()
  }
})

// --- Denial tests (AGENTS.md Tier 1: one per denial) ---

it.each(['channel_not_found', 'subscription_limit'] as const)(
  'denial: %s subscription refusal discards the held page and never shows it',
  async code => {
    const c = ordinaryClient()
    try {
      await c.boot()
      await c.sync.unwatch('A')

      const overlapped = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(overlapped.promise)
      await c.sync.watch('A')
      await flush()

      // HTTP 200 raced ahead of subscription refusal and is held.
      overlapped.resolve(ok({
        history_generation: generation,
        as_of_seq: 20,
        has_more: false,
        items: [{ kind: 'message', message: { ...msg(19), body: 'denied-secret' } }],
      }))
      await flush()

      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'denied-secret')).toBe(false)

      // Subscription is denied -> held page discarded immediately and never shown.
      c.handlers[0].onEvent({ type: 'error', channel_id: 'A', code })
      await flush()

      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'denied-secret')).toBe(false)

      // On the same socket, untagged channel_not_found after a prior confirmed generation triggers C9 (#120) reconnect;
      // on the clean socket it confirms C9 unavailability.
      if (code === 'channel_not_found') {
        await vi.advanceTimersByTimeAsync(1_000)
        c.handlers[1].onReady()
        c.handlers[1].onEvent({ type: 'error', channel_id: 'A', code })
        await flush()
      }
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'denied-secret')).toBe(false)
    } finally {
      await c.sync.close()
    }
  },
)

it('denial: access revoked while away (A9 revoke) blocks returning overlap and fences late responses', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    // Access is revoked while away.
    c.sync.channelAccess.revoke('A')
    const callsBefore = c.topicsApi.listTimeline.mock.calls.length

    // Returning to A clears A9 revoked and resets cursor to null (normal bootstrap, no returning overlap).
    const bootstrapPage = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(bootstrapPage.promise)
    const watching = c.sync.watch('A')
    await flush()

    // Cursor was reset, so only the single bootstrap read ran (no duplicate overlap).
    expect(c.sync.get().channels.A.cursor).toBeNull()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBefore + 1)

    // Server denies the bootstrap read with 404.
    bootstrapPage.resolve({ ok: false, kind: 'http', status: 404, error: 'channel not found' })
    await watching
    await flush()
    expect(c.topics.get('A').unavailable).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('denial: revoke then re-grant during the overlap rejects the pre-revoke response even after new subscription confirms', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const preRevoke = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(preRevoke.promise)
    await c.sync.watch('A')
    await flush()

    // Revoke during overlap, then re-grant (which resets cursor and starts fresh bootstrap).
    c.sync.channelAccess.revoke('A')

    const postRegrant = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(postRegrant.promise)
    c.sync.channelAccess.grant('A')
    await flush()

    postRegrant.resolve(ok({
      history_generation: generation,
      as_of_seq: 30,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(30), body: 'post-regrant-fresh' } }],
    }))
    await flush()
    c.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 30,
    })
    await flush()

    // Pre-revoke response arrives late, after re-grant subscription confirmed -> MUST be rejected.
    preRevoke.resolve(ok({
      history_generation: generation,
      as_of_seq: 20,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(20), body: 'pre-revoke-stale' } }],
    }))
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBe(30)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'pre-revoke-stale')).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'post-regrant-fresh')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('denial: reconnect during the overlap drops the old held page and rejects its late response', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const conn1Read = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(conn1Read.promise)
    await c.sync.watch('A')
    await flush()

    // Socket disconnects during overlap.
    c.handlers[0].onClose(1006)
    await flush()

    // Reconnect establishes connection #2 and subscription #2.
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    await flush()
    c.handlers[1].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 10,
    })
    await flush()

    // Late response from connection #1 arrives after connection #2 confirmed -> MUST be rejected.
    conn1Read.resolve(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'conn1-stale' } }],
    }))
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'conn1-stale')).toBe(false)

    // Normal read on connection #2 succeeds.
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(10), body: 'conn2-fresh' } }],
    }))
    expect(await c.topics.loadMain('A')).toBe(true)
    expect(c.topics.get('A').main.asOfSeq).toBe(10)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'conn2-fresh')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('denial: private Channel non-member URL hint and Guest bounds start no speculative overlap, and DM discovery does not overlap', async () => {
  const c = ordinaryClient()
  const listTimeline = vi.fn(async (channel: string): Promise<Result<TimelinePage>> => ok({
    history_generation: generation,
    as_of_seq: 10,
    has_more: false,
    items: [{ kind: 'message', message: { ...msg(10), channel_id: channel, body: `body-${channel}` } }],
  }))
  const session = createSession({
    selfId: 'guest-1',
    initialRole: 'guest',
    onEnded: vi.fn(),
    channelsApi: {
      listChannels: async () => ok({
        history_generation: generation,
        channels: [publicChannel('granted-public')],
      }),
      createChannel: async () => ok(publicChannel('granted-public')),
    },
    dmsApi: {
      list: async () => ok({ history_generation: generation, dms: [dmRow('dm-1')], next_cursor: null }),
      changes: async () => ok({ dms: [], next_cursor: '0', caught_up: true }),
      open: async () => ok(dmRow('dm-1')),
    },
    topicsApi: { ...c.topicsApi, listTimeline },
    sync: {
      api: {
        listChannelEvents: c.listChannelEvents,
        listMessages: vi.fn(async () => ok({ history_generation: generation, as_of_seq: 5, messages: [msg(5)], has_more: false })),
        sendMessage: c.sendMessage,
      },
      connect(h) { c.handlers.push(h); return { send: m => { c.controls.push(m) }, close: vi.fn() } },
    },
  })
  try {
    c.handlers[0].onReady()
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'granted-public', caught_up_seq: 10 })
    c.handlers[0].onEvent({ type: 'activity_ready' })
    await flush()

    // 1) Unknown private Channel URL hint (private non-member / outside Guest bounds): no speculative overlap.
    const callsBeforeHint = listTimeline.mock.calls.length
    session.channels.selectHint('private-non-member')
    await flush()
    // Bootstrap runs once (cursor === null), then server denies it.
    expect(listTimeline).toHaveBeenCalledTimes(callsBeforeHint + 1)
    c.handlers[0].onEvent({ type: 'error', channel_id: 'private-non-member', code: 'channel_not_found' })
    await flush()
    expect(session.topics.get('private-non-member').unavailable).toBe(true)

    // 2) Returning to DM does not start an overlapped listTimeline read.
    session.channels.selectHint('dm-1')
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'dm-1', caught_up_seq: 5 })
    await flush()

    session.channels.select('granted-public')
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'granted-public', caught_up_seq: 10 })
    await flush()

    const callsBeforeDmReturn = listTimeline.mock.calls.length
    session.channels.selectHint('dm-1')
    await flush()
    expect(listTimeline).toHaveBeenCalledTimes(callsBeforeDmReturn)

    // 3) Returning to known ordinary Channel 'granted-public' DOES overlap listTimeline with subscribe.
    const heldReturn = deferred<Result<TimelinePage>>()
    listTimeline.mockReturnValueOnce(heldReturn.promise)
    const callsBeforeOrdinaryReturn = listTimeline.mock.calls.length
    session.channels.select('granted-public')
    await flush()
    expect(listTimeline).toHaveBeenCalledTimes(callsBeforeOrdinaryReturn + 1)
    expect(session.topics.get('granted-public').main.asOfSeq).toBeUndefined()

    heldReturn.resolve(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(10), body: 'guest-granted-body' } }],
    }))
    await flush()
    // Held until subscribed confirms.
    expect(session.topics.get('granted-public').main.asOfSeq).toBeUndefined()

    // Guest grant removed before subscribed -> channel_not_found discards held page immediately!
    c.handlers[0].onEvent({ type: 'error', channel_id: 'granted-public', code: 'channel_not_found' })
    await flush()
    expect(session.topics.get('granted-public').main.asOfSeq).toBeUndefined()
    expect(session.topics.get('granted-public').lines.some(l => l.kind === 'message' && l.message.body === 'guest-granted-body')).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    c.handlers[1].onEvent({ type: 'error', channel_id: 'granted-public', code: 'channel_not_found' })
    await flush()
    expect(session.topics.get('granted-public').unavailable).toBe(true)
    expect(session.topics.get('granted-public').main.asOfSeq).toBeUndefined()
    expect(session.topics.get('granted-public').lines.some(l => l.kind === 'message' && l.message.body === 'guest-granted-body')).toBe(false)
  } finally {
    await session.close()
    await c.sync.close()
  }
})

it('denial: Organization switch, C10 unavailability and Session end drop the held page and fence late responses while preserving same-Session 401', async () => {
  // 1) Organization switch (session.close()) drops held page; late 401 on same Account Session still reports ended.
  const c = ordinaryClient()
  const onEnded = vi.fn()
  const session = createSession({
    selfId: 'me',
    onEnded,
    channelsApi: {
      listChannels: async () => ok({ history_generation: generation, channels: [publicChannel('A'), publicChannel('B')] }),
      createChannel: async () => ok(publicChannel('A')),
    },
    topicsApi: c.topicsApi,
    sync: {
      api: { listChannelEvents: c.listChannelEvents, listMessages: c.listMessages, sendMessage: c.sendMessage },
      connect(h) { c.handlers.push(h); return { send: m => { c.controls.push(m) }, close: vi.fn() } },
    },
  })
  try {
    c.handlers[0].onReady()
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
    await flush()

    session.channels.select('B')
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
    await flush()

    const pendingReturn = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(pendingReturn.promise)
    session.channels.select('A')
    await flush()

    // Organization switch closes the old session while overlap is in flight.
    await session.close()
    pendingReturn.resolve({ ok: false, kind: 'http', status: 401, error: 'unauthorized' })
    await flush()

    expect(session.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(onEnded).toHaveBeenCalledTimes(1)
  } finally {
    await c.sync.close()
  }

  // 2) C10 Organization unavailability drops the held page immediately.
  const activity = createActivity({ watched: () => true })
  const c2 = ordinaryClient(activity)
  try {
    await c2.boot()
    await c2.sync.unwatch('A')

    const held = deferred<Result<TimelinePage>>()
    c2.topicsApi.listTimeline.mockReturnValueOnce(held.promise)
    await c2.sync.watch('A')
    await flush()

    held.resolve(ok({
      history_generation: generation,
      as_of_seq: 20,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(20), body: 'org-lost-secret' } }],
    }))
    await flush()

    await c2.sync.unavailable()
    await flush()

    expect(c2.topics.get('A').unavailable).toBe(true)
    expect(c2.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c2.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'org-lost-secret')).toBe(false)
  } finally {
    activity.close()
    await c2.sync.close()
  }
})
