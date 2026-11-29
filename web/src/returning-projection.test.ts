import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Channel, Result, TimelinePage } from './api'
import { createActivity } from './activity'
import { dm } from './dm-test-helpers'
import { moveEvent } from './protocol-test-helpers'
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

it('gates Move replay before subscribed behind the same access gate and never publishes unconfirmed', async () => {
  // 1) Move replay before subscribed holds main.loading and defers the refetch until confirmation.
  const c1 = ordinaryClient()
  try {
    await c1.boot()
    await c1.sync.unwatch('A')

    const preMove = deferred<Result<TimelinePage>>()
    const postMove = deferred<Result<TimelinePage>>()
    c1.topicsApi.listTimeline
      .mockReturnValueOnce(preMove.promise)
      .mockReturnValueOnce(postMove.promise)
    const callsBeforeReturn = c1.topicsApi.listTimeline.mock.calls.length

    await c1.sync.watch('A')
    await flush()
    expect(c1.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

    preMove.resolve(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(10), body: 'pre-move-held' } }],
    }))
    await flush()

    // Move replay arrives BEFORE subscribed confirms.
    c1.handlers[0].onEvent(moveEvent(11, 'id10'))
    await flush()

    // Interval before subscribed: no unguarded read starts, loading stays true, nothing publishes.
    expect(c1.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c1.topics.get('A').main.loading).toBe(true)
    expect(c1.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c1.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'pre-move-held')).toBe(false)

    // Even an explicit loadMain during the unconfirmed interval waits for subscribed.
    const loadDuringUnconfirmed = c1.topics.loadMain('A')
    await flush()
    expect(c1.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

    // Confirmation releases the gate and runs the normal post-move read.
    c1.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 11,
    })
    await flush()
    expect(c1.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 2)

    postMove.resolve(ok({
      history_generation: generation,
      as_of_seq: 11,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'post-move-fresh' } }],
    }))
    await loadDuringUnconfirmed
    await flush()

    expect(c1.topics.get('A').main.asOfSeq).toBe(11)
    expect(c1.topics.get('A').main.loading).toBe(false)
    expect(c1.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'post-move-fresh')).toBe(true)
    expect(c1.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'pre-move-held')).toBe(false)
  } finally {
    await c1.sync.close()
  }

  // 2) Move replay followed by denial before subscribed never starts a second main read.
  const c2 = ordinaryClient()
  try {
    await c2.boot()
    await c2.sync.unwatch('A')

    const preMove = deferred<Result<TimelinePage>>()
    c2.topicsApi.listTimeline.mockReturnValueOnce(preMove.promise)
    const callsBeforeReturn = c2.topicsApi.listTimeline.mock.calls.length

    await c2.sync.watch('A')
    await flush()
    c2.handlers[0].onEvent(moveEvent(11, 'id10'))
    await flush()
    expect(c2.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c2.topics.get('A').main.loading).toBe(true)

    c2.handlers[0].onEvent({ type: 'error', channel_id: 'A', code: 'subscription_limit' })
    await flush()

    expect(c2.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c2.topics.get('A').unavailable).toBe(true)
    expect(c2.topics.get('A').main.asOfSeq).toBeUndefined()
  } finally {
    await c2.sync.close()
  }
})

it('gates tombstone arrival before subscribed without clearing main.loading or allowing an unguarded read', async () => {
  for (const resolvedBeforeTombstone of [true, false]) {
    const c = ordinaryClient()
    try {
      await c.boot()
      await c.sync.unwatch('A')

      const preTombstone = deferred<Result<TimelinePage>>()
      const postTombstone = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline
        .mockReturnValueOnce(preTombstone.promise)
        .mockReturnValueOnce(postTombstone.promise)
      const callsBeforeReturn = c.topicsApi.listTimeline.mock.calls.length

      await c.sync.watch('A')
      await flush()

      if (resolvedBeforeTombstone) {
        preTombstone.resolve(ok({
          history_generation: generation,
          as_of_seq: 11,
          has_more: false,
          items: [{ kind: 'message', message: { ...msg(11), body: 'deleted-secret', version: 11 } }],
        }))
        await flush()
      }

      // Tombstone arrives BEFORE subscribed; flush to inspect the unconfirmed interval.
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'create',
        seq: 11,
        message: { ...msg(11), body: '', deleted: true, version: 12 },
      })
      await flush()

      // main.loading stays true and no unguarded read starts before subscribed.
      expect(c.topics.get('A').main.loading).toBe(true)
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

      if (!resolvedBeforeTombstone) {
        // Late pre-tombstone response resolving before subscribed must stay discarded.
        preTombstone.resolve(ok({
          history_generation: generation,
          as_of_seq: 11,
          has_more: false,
          items: [{ kind: 'message', message: { ...msg(11), body: 'deleted-secret', version: 11 } }],
        }))
        await flush()
        expect(c.topics.get('A').main.loading).toBe(true)
        expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      }

      const loadDuringUnconfirmed = c.topics.loadMain('A')
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

      // Confirmation triggers the fallback read after access is confirmed.
      c.handlers[0].onEvent({
        history_generation: generation,
        type: 'subscribed',
        channel_id: 'A',
        caught_up_seq: 11,
      })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 2)

      postTombstone.resolve(ok({
        history_generation: generation,
        as_of_seq: 12,
        has_more: false,
        items: [{ kind: 'message', message: { ...msg(11), body: '', deleted: true, version: 12 } }],
      }))
      await loadDuringUnconfirmed
      await flush()

      expect(c.topics.get('A').main.asOfSeq).toBe(12)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'deleted-secret')).toBe(false)
    } finally {
      await c.sync.close()
    }
  }
})

it('runs the normal fallback read when confirmation wins the race and the overlapped read then fails transiently', async () => {
  for (const failure of [
    { ok: false, kind: 'network' } as const,
    { ok: false, kind: 'http', status: 503, error: 'service_unavailable' } as const,
  ]) {
    const c = ordinaryClient()
    try {
      await c.boot()
      await c.sync.unwatch('A')

      const overlapped = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline
        .mockReturnValueOnce(overlapped.promise)
        .mockResolvedValueOnce(ok({
          history_generation: generation,
          as_of_seq: 10,
          has_more: false,
          items: [{ kind: 'message', message: { ...msg(10), body: 'fallback-after-confirm' } }],
        }))
      const callsBeforeReturn = c.topicsApi.listTimeline.mock.calls.length

      await c.sync.watch('A')
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

      // Confirmation wins the race while the overlap read is still in flight.
      c.handlers[0].onEvent({
        history_generation: generation,
        type: 'subscribed',
        channel_id: 'A',
        caught_up_seq: 10,
      })
      await flush()
      expect(c.topics.get('A').main.loading).toBe(true)
      expect(c.topics.get('A').main.error).toBe(false)

      // Overlapped read fails transiently AFTER confirmation -> normal read runs (no stuck main.error).
      overlapped.resolve(failure)
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 2)
      expect(c.topics.get('A').main.error).toBe(false)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').main.asOfSeq).toBe(10)
      expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'fallback-after-confirm')).toBe(true)
    } finally {
      await c.sync.close()
    }
  }
})

it('denial: private Channel non-member with a retained cursor starts no speculative overlap (known-ordinary gate)', async () => {
  const c = ordinaryClient()
  let memberOfPrivate = true
  const listTimeline = vi.fn(async (channel: string): Promise<Result<TimelinePage>> => ok({
    history_generation: generation,
    as_of_seq: 10,
    has_more: false,
    items: [{ kind: 'message', message: { ...msg(10), channel_id: channel, body: `body-${channel}` } }],
  }))
  const session = createSession({
    selfId: 'member-1',
    initialRole: 'member',
    onEnded: vi.fn(),
    channelsApi: {
      listChannels: async () => ok({
        history_generation: generation,
        channels: memberOfPrivate
          ? [publicChannel('public-a'), publicChannel('private-c', 'private')]
          : [publicChannel('public-a')],
      }),
      createChannel: async () => ok(publicChannel('public-a')),
    },
    topicsApi: { ...c.topicsApi, listTimeline },
    sync: {
      api: { listChannelEvents: c.listChannelEvents, listMessages: c.listMessages, sendMessage: c.sendMessage },
      connect(h) { c.handlers.push(h); return { send: m => { c.controls.push(m) }, close: vi.fn() } },
    },
  })
  try {
    c.handlers[0].onReady()
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'public-a', caught_up_seq: 10 })
    await flush()

    // Visit private-c while a member so its cursor is retained.
    session.channels.select('private-c')
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'private-c', caught_up_seq: 10 })
    await flush()
    expect(session.sync.get().channels['private-c'].cursor).toBe(10)

    // Switch away to public-a; cursor for private-c remains retained.
    session.channels.select('public-a')
    await flush()
    c.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'public-a', caught_up_seq: 10 })
    await flush()

    // User is removed from private-c; Channel list refresh drops it from known ordinary Channels.
    memberOfPrivate = false
    await session.channels.load()
    await flush()
    expect(session.channels.isOrdinary('private-c')).toBe(false)
    expect(session.sync.get().channels['private-c'].cursor).toBe(10)

    // Returning to private-c via URL hint exercises the returning path (retained cursor) without known-ordinary status.
    const callsBeforeReturn = listTimeline.mock.calls.length
    let loadingObserved = false
    const stopObserving = session.topics.subscribe(() => {
      if (session.topics.get('private-c').main.loading) loadingObserved = true
    }, 'private-c')
    session.channels.selectHint('private-c')

    // At the moment the watch starts (before any deferred validity check runs), no loading gate / held overlap is installed.
    expect(session.sync.get().channels['private-c'].watched).toBe(true)
    expect(session.sync.get().channels['private-c'].cursor).toBe(10)
    expect(session.topics.get('private-c').main.loading).toBe(false)
    expect(loadingObserved).toBe(false)
    await flush()
    stopObserving()

    // Known-ordinary gate blocks speculative overlap despite the retained cursor.
    expect(loadingObserved).toBe(false)
    expect(listTimeline).toHaveBeenCalledTimes(callsBeforeReturn)

    // Server denies subscription; private-c becomes unavailable with zero speculative projection reads.
    c.handlers[0].onEvent({ type: 'error', channel_id: 'private-c', code: 'channel_not_found' })
    await flush()
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    c.handlers[1].onEvent({ type: 'error', channel_id: 'private-c', code: 'channel_not_found' })
    await flush()

    expect(listTimeline).toHaveBeenCalledTimes(callsBeforeReturn)
    expect(session.topics.get('private-c').unavailable).toBe(true)
    expect(session.topics.get('private-c').main.asOfSeq).toBeUndefined()
  } finally {
    await session.close()
    await c.sync.close()
  }
})

it('denial: Organization switch fences a late successful page from the old Organization so it populates neither view', async () => {
  const c1 = ordinaryClient()
  const c2 = ordinaryClient()
  const onEnded = vi.fn()
  const org1ListTimeline = vi.fn(async (channel: string): Promise<Result<TimelinePage>> => ok({
    history_generation: generation,
    as_of_seq: 10,
    has_more: false,
    items: [{ kind: 'message', message: { ...msg(10), channel_id: channel, body: `org1-init-${channel}` } }],
  }))
  const org2ListTimeline = vi.fn(async (channel: string): Promise<Result<TimelinePage>> => ok({
    history_generation: generation,
    as_of_seq: 5,
    has_more: false,
    items: [{ kind: 'message', message: { ...msg(5), channel_id: channel, body: `org2-init-${channel}` } }],
  }))
  const org1 = createSession({
    selfId: 'me',
    organizationId: 'org-1',
    onEnded,
    channelsApi: {
      listChannels: async () => ok({ history_generation: generation, channels: [publicChannel('A'), publicChannel('B')] }),
      createChannel: async () => ok(publicChannel('A')),
    },
    topicsApi: { ...c1.topicsApi, listTimeline: org1ListTimeline },
    sync: {
      api: { listChannelEvents: c1.listChannelEvents, listMessages: c1.listMessages, sendMessage: c1.sendMessage },
      connect(h) { c1.handlers.push(h); return { send: m => { c1.controls.push(m) }, close: vi.fn() } },
    },
  })
  let org2: ReturnType<typeof createSession> | undefined
  try {
    c1.handlers[0].onReady()
    await flush()
    c1.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
    await flush()

    org1.channels.select('B')
    await flush()
    c1.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
    await flush()

    const org1Overlap = deferred<Result<TimelinePage>>()
    org1ListTimeline.mockReturnValueOnce(org1Overlap.promise)
    org1.channels.select('A')
    await flush()

    // Switch Organizations: close org-1 and open org-2 with the same Channel ID 'A'.
    await org1.close()
    const org2Bootstrap = deferred<Result<TimelinePage>>()
    org2ListTimeline.mockReturnValueOnce(org2Bootstrap.promise)
    org2 = createSession({
      selfId: 'me',
      organizationId: 'org-2',
      onEnded,
      channelsApi: {
        listChannels: async () => ok({ history_generation: generation, channels: [publicChannel('A')] }),
        createChannel: async () => ok(publicChannel('A')),
      },
      topicsApi: { ...c2.topicsApi, listTimeline: org2ListTimeline },
      sync: {
        api: { listChannelEvents: c2.listChannelEvents, listMessages: c2.listMessages, sendMessage: c2.sendMessage },
        connect(h) { c2.handlers.push(h); return { send: m => { c2.controls.push(m) }, close: vi.fn() } },
      },
    })
    c2.handlers[0].onReady()
    await flush()

    // Late successful page from org-1 arrives after switching to org-2 -> must populate neither view.
    org1Overlap.resolve(ok({
      history_generation: generation,
      as_of_seq: 20,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(20), body: 'org1-late-secret' } }],
    }))
    await flush()

    expect(org1.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(org1.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'org1-late-secret')).toBe(false)
    expect(org2.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(org2.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'org1-late-secret')).toBe(false)
    expect(onEnded).not.toHaveBeenCalled()

    // org-2's own page loads cleanly without contamination from org-1.
    org2Bootstrap.resolve(ok({
      history_generation: generation,
      as_of_seq: 5,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(5), body: 'org2-fresh-body' } }],
    }))
    await flush()
    c2.handlers[0].onEvent({ history_generation: generation, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
    await flush()

    expect(org2.topics.get('A').main.asOfSeq).toBe(5)
    expect(org2.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'org2-fresh-body')).toBe(true)
    expect(org2.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'org1-late-secret')).toBe(false)
    expect(org1.topics.get('A').main.asOfSeq).toBeUndefined()
  } finally {
    await org2?.close()
    await c1.sync.close()
    await c2.sync.close()
  }
})

it('gates Move replay with a Topic open so nothing publishes to main before subscribed', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.topics.loadTopic('A', 'T')
    expect(c.topics.get('A').topic('T').initialized).toBe(true)
    expect(c.topics.get('A').main.asOfSeq).toBe(10)

    // Disconnect and reconnect so the replacement subscription is unconfirmed while Topic T is open.
    c.handlers[0].onClose(1006)
    await flush()
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    await flush()
    expect(c.sync.get().channels.A.subscription?.confirmed).toBe(false)

    const postMove = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(postMove.promise)
    const callsBeforeMove = c.topicsApi.listTimeline.mock.calls.length

    // Move replay arrives before subscribed while Topic T is active.
    c.handlers[1].onEvent(moveEvent(11, 'id10'))
    await flush()

    // Nothing is fetched or published to main before subscribed.
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeMove)
    expect(c.topics.get('A').main.loading).toBe(true)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeMove)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Confirmation releases the gate and publishes the post-move main page.
    c.handlers[1].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 11,
    })
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeMove + 1)

    postMove.resolve(ok({
      history_generation: generation,
      as_of_seq: 11,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'post-move-topic-open' } }],
    }))
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBe(11)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'post-move-topic-open')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('keeps the Move confirmation gate across disconnect and reconnect until the new subscription confirms', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const preMove = deferred<Result<TimelinePage>>()
    const postReconnect = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline
      .mockReturnValueOnce(preMove.promise)
      .mockReturnValueOnce(postReconnect.promise)
    const callsBeforeReturn = c.topicsApi.listTimeline.mock.calls.length

    await c.sync.watch('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

    // Move replay arrives before subscribed.
    c.handlers[0].onEvent(moveEvent(11, 'id10'))
    await flush()
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Disconnect does not release the gate or let loadMain publish.
    c.handlers[0].onClose(1006)
    await flush()
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.loading).toBe(true)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Reconnect sends a new subscription; before subscribed nothing is published to main.
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    await flush()
    expect(c.sync.get().channels.A.subscription?.confirmed).toBe(false)
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Confirmation on the replacement subscription releases the gate and publishes.
    c.handlers[1].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 11,
    })
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 2)

    postReconnect.resolve(ok({
      history_generation: generation,
      as_of_seq: 11,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'post-move-reconnected' } }],
    }))
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBe(11)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'post-move-reconnected')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('keeps the tombstone confirmation gate across disconnect and reconnect until the new subscription confirms', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    await c.sync.unwatch('A')

    const preTombstone = deferred<Result<TimelinePage>>()
    const postReconnect = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline
      .mockReturnValueOnce(preTombstone.promise)
      .mockReturnValueOnce(postReconnect.promise)
    const callsBeforeReturn = c.topicsApi.listTimeline.mock.calls.length

    await c.sync.watch('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)

    // Tombstone arrives before subscribed.
    c.handlers[0].onEvent({
      type: 'message',
      kind: 'create',
      seq: 11,
      message: { ...msg(11), body: '', deleted: true, version: 12 },
    })
    await flush()
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Disconnect does not release the gate or let loadMain publish.
    c.handlers[0].onClose(1006)
    await flush()
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.loading).toBe(true)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Reconnect sends a new subscription; before subscribed nothing is published to main.
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    await flush()
    expect(c.sync.get().channels.A.subscription?.confirmed).toBe(false)
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Confirmation on the replacement subscription releases the gate and publishes.
    c.handlers[1].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 11,
    })
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeReturn + 2)

    postReconnect.resolve(ok({
      history_generation: generation,
      as_of_seq: 12,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(10), body: 'post-tombstone-reconnected' } }],
    }))
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBe(12)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'post-tombstone-reconnected')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('does not publish an in-flight loadMain reanchor before the replacement subscription confirms', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    expect(c.topics.get('A').main.asOfSeq).toBe(10)

    // Advance live messages past MAIN_MESSAGE_LIMIT so the earliest visible line exceeds asOfSeq (10) and loadMain reanchors.
    for (let seq = 11; seq <= 450; seq++) c.event(seq)
    await flush()
    expect(c.topics.get('A').main.asOfSeq).toBe(10)

    const reanchorInFlight = deferred<Result<TimelinePage>>()
    const reanchorAfterConfirm = deferred<Result<TimelinePage>>()
    const olderPageAfterConfirm = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline
      .mockReturnValueOnce(reanchorInFlight.promise)
      .mockReturnValueOnce(reanchorAfterConfirm.promise)
      .mockReturnValueOnce(olderPageAfterConfirm.promise)
    const callsBeforeLoad = c.topicsApi.listTimeline.mock.calls.length

    const loadBeforeDisconnect = c.topics.loadMain('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 1)

    // Disconnect and reconnect without confirming the replacement subscription.
    c.handlers[0].onClose(1006)
    await flush()
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    await flush()
    expect(c.sync.get().channels.A.subscription?.confirmed).toBe(false)

    // In-flight reanchor resolves before subscribed: main watermark must not advance and no older-page read may start.
    reanchorInFlight.resolve(ok({
      history_generation: generation,
      as_of_seq: 450,
      has_more: true,
      items: [{ kind: 'message', message: { ...msg(450), body: 'unconfirmed-reanchor' } }],
    }))
    expect(await loadBeforeDisconnect).toBe(false)
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBe(10)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 1)

    // After the replacement subscription confirms, loadMain reanchors and loads older history normally.
    c.handlers[1].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 450,
    })
    await flush()

    const loadAfterConfirm = c.topics.loadMain('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 2)

    reanchorAfterConfirm.resolve(ok({
      history_generation: generation,
      as_of_seq: 450,
      has_more: true,
      items: [{ kind: 'message', message: { ...msg(450), body: 'confirmed-reanchor' } }],
    }))
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 3)

    olderPageAfterConfirm.resolve(ok({
      history_generation: generation,
      as_of_seq: 450,
      has_more: true,
      items: [{ kind: 'message', message: { ...msg(50), body: 'older-after-confirm' } }],
    }))
    expect(await loadAfterConfirm).toBe(true)
    await flush()

    expect(c.topics.get('A').main.asOfSeq).toBe(450)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'older-after-confirm')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('retries a post-Move refresh once after confirmation when its response arrives during disconnect', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    expect(c.topics.get('A').main.asOfSeq).toBe(10)

    const postMoveInFlight = deferred<Result<TimelinePage>>()
    const postConfirmRetry = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline
      .mockReturnValueOnce(postMoveInFlight.promise)
      .mockReturnValueOnce(postConfirmRetry.promise)
    const callsBeforeMove = c.topicsApi.listTimeline.mock.calls.length

    // Move arrives while confirmed, starting the post-Move main refresh.
    c.handlers[0].onEvent(moveEvent(11, 'id10'))
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeMove + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Socket drops while the post-Move refresh is in flight, and its response arrives during disconnect.
    c.handlers[0].onClose(1006)
    await flush()
    postMoveInFlight.resolve(ok({
      history_generation: generation,
      as_of_seq: 11,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'discarded-during-disconnect' } }],
    }))
    await flush()

    // Nothing publishes to main before subscribed on the replacement subscription.
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'discarded-during-disconnect')).toBe(false)

    // Reconnect sends a new subscription; still nothing publishes or fetches before subscribed.
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    await flush()
    expect(c.sync.get().channels.A.subscription?.confirmed).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeMove + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Confirmation on the replacement subscription retries the post-Move refresh exactly once.
    c.handlers[1].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 11,
    })
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeMove + 2)

    postConfirmRetry.resolve(ok({
      history_generation: generation,
      as_of_seq: 11,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'post-move-after-confirm' } }],
    }))
    await flush()

    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeMove + 2)
    expect(c.topics.get('A').main.asOfSeq).toBe(11)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'post-move-after-confirm')).toBe(true)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'discarded-during-disconnect')).toBe(false)
  } finally {
    await c.sync.close()
  }
})

it('recovers main with a fresh read after confirmation when snapshot_expired arrives during disconnect', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    expect(c.topics.get('A').main.asOfSeq).toBe(10)

    const expiredInFlight = deferred<Result<TimelinePage>>()
    const recoveredAfterConfirm = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline
      .mockReturnValueOnce(expiredInFlight.promise)
      .mockReturnValueOnce(recoveredAfterConfirm.promise)
    const callsBeforeLoad = c.topicsApi.listTimeline.mock.calls.length

    const loadBeforeDisconnect = c.topics.loadMain('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 1)

    // Socket drops while the main read is in flight, then snapshot_expired arrives during disconnect.
    c.handlers[0].onClose(1006)
    await flush()
    expiredInFlight.resolve({ ok: false, kind: 'http', status: 409, error: 'snapshot_expired' })
    expect(await loadBeforeDisconnect).toBe(false)
    await flush()

    // Nothing reaches main and no retry starts before subscribed on the replacement subscription.
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Reconnect sends a new subscription; still nothing publishes or fetches before subscribed.
    await vi.advanceTimersByTimeAsync(1_000)
    c.handlers[1].onReady()
    await flush()
    expect(c.sync.get().channels.A.subscription?.confirmed).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 1)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

    // Confirmation on the replacement subscription recovers main with a fresh read.
    c.handlers[1].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 10,
    })
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 2)

    recoveredAfterConfirm.resolve(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'recovered-after-snapshot-expired' } }],
    }))
    await flush()

    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 2)
    expect(c.topics.get('A').main.asOfSeq).toBe(10)
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'recovered-after-snapshot-expired')).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('stops after one deferred snapshot_expired recovery read when an Edit makes the fresh response stale', async () => {
  const c = ordinaryClient()
  try {
    await c.boot()
    expect(c.topics.get('A').main.asOfSeq).toBe(10)

    const expiredInFlight = deferred<Result<TimelinePage>>()
    const recoveredAfterConfirm = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline
      .mockReturnValueOnce(expiredInFlight.promise)
      .mockReturnValueOnce(recoveredAfterConfirm.promise)
    const callsBeforeLoad = c.topicsApi.listTimeline.mock.calls.length

    const loadBeforeDisconnect = c.topics.loadMain('A')
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 1)

    // Socket drops while the main read is in flight, then snapshot_expired arrives during disconnect.
    c.handlers[0].onClose(1006)
    await flush()
    expiredInFlight.resolve({ ok: false, kind: 'http', status: 409, error: 'snapshot_expired' })
    expect(await loadBeforeDisconnect).toBe(false)
    await flush()

    // Reconnect and confirm the replacement subscription to release the single recovery read.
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
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 2)

    // An Edit arrives while the recovery read is in flight, advancing mutationSeq above the response's as_of_seq.
    c.handlers[1].onEvent({
      type: 'message',
      kind: 'create',
      seq: 11,
      message: { ...msg(11), body: 'edited-during-recovery', version: 12 },
    })
    await flush()
    expect(c.sync.get().channels.A.mutationSeq).toBe(12)

    recoveredAfterConfirm.resolve(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(9), body: 'stale-recovery-response' } }],
    }))
    await flush()

    // Single-retry invariant: the stale recovery response must fail instead of issuing a second recovery read.
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeLoad + 2)
    expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').main.error).toBe(true)
  } finally {
    await c.sync.close()
  }
})

it('defers an older loadMain request during an unconfirmed subscription and runs it once subscribed', async () => {
  const c = ordinaryClient()
  try {
    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: true,
      items: [{ kind: 'message', message: { ...msg(10), body: 'boot-latest' } }],
    }))
    await c.sync.start()
    await c.sync.watch('A')
    await flush()
    // Bootstrap finished, but the WebSocket subscription is not yet confirmed.
    expect(c.topics.get('A').main.asOfSeq).toBe(10)
    expect(c.topics.get('A').main.hasMore).toBe(true)
    expect(c.sync.get().channels.A.subscription?.confirmed).not.toBe(true)

    const olderPage = deferred<Result<TimelinePage>>()
    c.topicsApi.listTimeline.mockReturnValueOnce(olderPage.promise)
    const callsBeforeOlder = c.topicsApi.listTimeline.mock.calls.length

    // Older paging requested before subscribed defers until confirmation instead of silently dropping.
    expect(await c.topics.loadMain('A')).toBe(false)
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeOlder)
    expect(c.topics.get('A').main.loading).toBe(true)

    c.handlers[0].onReady()
    await flush()
    c.handlers[0].onEvent({
      history_generation: generation,
      type: 'subscribed',
      channel_id: 'A',
      caught_up_seq: 10,
    })
    await flush()
    expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeOlder + 1)

    olderPage.resolve(ok({
      history_generation: generation,
      as_of_seq: 10,
      has_more: false,
      items: [{ kind: 'message', message: { ...msg(1), body: 'first-unread-older-page' } }],
    }))
    await flush()

    expect(c.topics.get('A').main.loading).toBe(false)
    expect(c.topics.get('A').main.hasMore).toBe(false)
    expect(c.topics.get('A').lines.some(l => l.kind === 'message' && l.message.body === 'first-unread-older-page')).toBe(true)
  } finally {
    await c.sync.close()
  }
})
