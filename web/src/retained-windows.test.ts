import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActivity } from './activity'
import type { Message, Result, TimelinePage, TopicSummaryResponse } from './api'
import { INACTIVE_CHANNEL_LIMIT, MAIN_MESSAGE_LIMIT } from './protocol-types'
import { createSession } from './session'
import { flush } from './sync-test-helpers'
import { deferred, msg, ok, summary, topicClient } from './topic-test-helpers'
import { channel, fakeNetwork, record, settle } from './adapter-test-helpers.svelte'

const GEN = '00000000-0000-4000-8000-000000000515'
const GEN_2 = '00000000-0000-4000-8000-000000000516'

const channelMsg = (channelId: string, seq: number, topic: string | null = null, generation = GEN): Message => ({
  ...msg(seq, topic),
  history_generation: generation,
  channel_id: channelId,
  id: `${channelId}-id${seq}`,
  client_message_id: `${channelId}-auto-${seq}`,
})

const pageFor = (channelId: string, from: number, count: number, generation = GEN): TimelinePage => {
  const items = Array.from({ length: count }, (_, i) => ({
    kind: 'message' as const,
    message: channelMsg(channelId, from + i, null, generation),
  }))
  return {
    history_generation: generation,
    as_of_seq: from + count - 1,
    has_more: from > 1,
    items,
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('retained inactive projection windows (#1183)', () => {
  it('retains inactive Channel projection windows across switch-back without refetching listTimeline and reconciles replayed events', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok({
        history_generation: GEN,
        as_of_seq: 10,
        has_more: true,
        items: [
          { kind: 'message' as const, message: channelMsg(ch, 8) },
          { kind: 'topic' as const, topic: { ...summary('T', 10, 3), latest_message: channelMsg(ch, 10, 'T') } },
        ],
      })) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(1)
      expect(c.topics.get('A').main.asOfSeq).toBe(10)

      // Switch A -> B -> A while connected.
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)

      await c.sync.unwatch('B')
      await c.sync.watch('A')
      // Retained rows and asOfSeq are immediately available without another listTimeline call.
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topics.get('A').main.asOfSeq).toBe(10)
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([8, 10])
      expect(c.topics.hasActivitySummary('A', 'T')).toBe(true)

      // Subscription replays new message after cursor and reconciles into the retained window.
      const replayed = channelMsg('A', 11)
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 11, message: replayed })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 11 })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([8, 10, 11])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('evicts least-recently-used inactive windows to stay within MAIN_MESSAGE_LIMIT and INACTIVE_CHANNEL_LIMIT', async () => {
    const c = topicClient()
    try {
      await c.sync.start()
      c.handlers[0].onReady()

      // 1) Eviction by INACTIVE_CHANNEL_LIMIT (5 inactive slots) even when total records < MAIN_MESSAGE_LIMIT.
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 5))) as typeof c.topicsApi.listTimeline)
      const smallChannels = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6']
      for (const ch of smallChannels) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 5 })
        await flush()
        await c.sync.unwatch(ch)
      }
      // Only the 5 most recently unwatched channels (c2..c6) retain asOfSeq; c0 and c1 were evicted.
      expect(c.topics.get('c0').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('c1').main.asOfSeq).toBeUndefined()
      for (const ch of smallChannels.slice(smallChannels.length - INACTIVE_CHANNEL_LIMIT)) {
        expect(c.topics.get(ch).main.asOfSeq).toBe(5)
      }

      // 2) Eviction by MAIN_MESSAGE_LIMIT (400 records shared across watched + inactive windows).
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 200))) as typeof c.topicsApi.listTimeline)
      for (const ch of ['bigA', 'bigB']) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 200 })
        await flush()
        await c.sync.unwatch(ch)
      }
      // bigA (200) + bigB (200) = 400 <= MAIN_MESSAGE_LIMIT; earlier small channels were evicted.
      expect(c.topics.get('bigA').main.asOfSeq).toBe(200)
      expect(c.topics.get('bigB').main.asOfSeq).toBe(200)

      // Loading bigC (100) pushes total to 500 > 400 -> evicts LRU inactive bigA (200), keeping bigB (200) + bigC (100) = 300.
      c.topicsApi.listTimeline.mockImplementationOnce((async (ch = 'A') => ok(pageFor(ch, 1, 100))) as typeof c.topicsApi.listTimeline)
      await c.sync.watch('bigC')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigC', caught_up_seq: 100 })
      await flush()
      expect(c.topics.get('bigA').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('bigB').main.asOfSeq).toBe(200)
      expect(c.topics.get('bigC').main.asOfSeq).toBe(100)
      const totalHeld = ['bigA', 'bigB', 'bigC'].reduce((n, ch) => n + c.topics.get(ch).lines.length, 0)
      expect(totalHeld).toBeLessThanOrEqual(MAIN_MESSAGE_LIMIT)
    } finally {
      await c.sync.close()
    }
  })

  it('drops inactive retained windows when the connection drops and shows no retained rows while disconnected or after reconnect', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 3))) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 3 })
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(3)

      // Connection drops while A is inactive and B is watched.
      c.handlers[0].onClose(1006)
      await flush()
      // Active B stays visible during reconnect (docs/ui.md §5), while inactive A is purged.
      expect(c.topics.get('B').main.asOfSeq).toBe(3)
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Switching B -> A while disconnected also drops B and shows no retained rows for A.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('B').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Reconnecting does not restore pre-disconnect retained rows until a fresh authorized read succeeds.
      await vi.advanceTimersByTimeAsync(10_000)
      c.handlers.at(-1)!.onReady()
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('denial: access revoked while away purges retained window and shows no retained rows on return', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.c1 = ok(pageFor('c1', 1, 3))
      net.timelines.c2 = ok(pageFor('c2', 1, 2))
      net.lists[0].resolve(ok({ history_generation: GEN, channels: [channel('c1', 'one'), channel('c2', 'two')] }))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 3)
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(3)

      // Switch c1 -> c2 so c1 is retained inactive.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 2)
      await settle()
      expect(session.topics.get('c1').main.asOfSeq).toBe(3)

      // Server revokes access to c1 while user is on c2.
      net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
      await settle()
      expect(session.topics.get('c1').main.asOfSeq).toBeUndefined()
      expect(session.topics.get('c1').lines).toEqual([])

      // Returning to c1 shows no retained rows and fails with C9 when the server denies.
      net.timelines.c1 = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
      session.channels.selectHint('c1')
      await settle()
      expect(session.topics.get('c1').lines).toEqual([])
      expect(session.topics.get('c1').main.asOfSeq).toBeUndefined()
      await session.topics.loadMain('c1')
      await settle()
      expect(session.topics.get('c1').lines).toEqual([])
      expect(session.topics.get('c1').unavailable).toBe(true)
    } finally {
      session.close()
    }
  })

  it('denial: revoke then re-grant purges pre-revoke window, fences late pre-revoke response, and loads fresh authorized rows', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementationOnce(async () => ok(pageFor('A', 5, 3)))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 7 })
      await flush()

      // Start an in-flight older page and summary read before unwatch + revoke.
      const latePage = deferred<Result<TimelinePage>>()
      const lateSummary = deferred<Result<TopicSummaryResponse>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(latePage.promise)
      c.topicsApi.getTopicSummary.mockReturnValueOnce(lateSummary.promise)
      const pendingPage = c.topics.loadMain('A')
      const pendingSummary = c.topics.loadSummary('A', 'T')
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)

      await c.sync.unwatch('A')
      // Revoke while away purges retained window and fences pre-revoke responses.
      c.topics.activityRevoke('A')
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Re-grant while away still must not expose pre-revoke rows.
      c.topics.activityAccess('A')
      await c.sync.watch('A')
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

      // Pre-revoke responses arrive late after revoke and re-grant: both are fenced.
      latePage.resolve(ok(pageFor('A', 1, 2)))
      lateSummary.resolve(ok({ history_generation: GEN, as_of_seq: 5, topic: summary('T', 5, 2) }))
      await Promise.all([pendingPage, pendingSummary])
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

      // Fresh authorized read populates the post-grant window.
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 20,
        has_more: false,
        items: [{ kind: 'message', message: channelMsg('A', 20) }],
      }))
      await c.topics.loadMain('A')
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(20)
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([20])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: private Channel non-member retains nothing and stays denied on return while authorized member retains', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.privAllowed = ok(pageFor('privAllowed', 1, 2))
      net.timelines.privDenied = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [
          { ...channel('privAllowed', 'secret-member'), visibility: 'private' },
          channel('pub', 'general'),
        ],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('privAllowed', 2)
      await settle()

      // Authorized positive control: member retains private Channel window across switch.
      session.channels.select('pub')
      await settle()
      expect(session.topics.get('privAllowed').main.asOfSeq).toBe(2)

      // Non-member attempts to open an unauthorized private Channel via direct hint.
      session.channels.selectHint('privDenied')
      await settle()
      expect(session.topics.get('privDenied').lines).toEqual([])
      expect(session.topics.get('privDenied').main.asOfSeq).toBeUndefined()
      expect(session.topics.get('privDenied').unavailable).toBe(true)

      // Switching away and returning again retains nothing and denies again.
      session.channels.select('pub')
      await settle()
      expect(session.topics.get('privDenied').main.asOfSeq).toBeUndefined()
      expect(session.topics.get('privDenied').lines).toEqual([])
      session.channels.selectHint('privDenied')
      await settle()
      expect(session.topics.get('privDenied').lines).toEqual([])
      expect(session.topics.get('privDenied').unavailable).toBe(true)
    } finally {
      session.close()
    }
  })

  it('denial: Organization switch and sign-out purge all retained windows', async () => {
    const netOrg1 = fakeNetwork()
    const org1 = createSession({ selfId: 'me', onEnded: vi.fn(), ...netOrg1.options('me'), organizationId: 'org-1' })
    netOrg1.timelines.c1 = ok(pageFor('c1', 1, 3))
    netOrg1.timelines.c2 = ok(pageFor('c2', 1, 2))
    netOrg1.lists[0].resolve(ok({ history_generation: GEN, channels: [channel('c1', 'one'), channel('c2', 'two')] }))
    netOrg1.socket.onReady()
    await settle()
    netOrg1.subscribed('c1', 3)
    await settle()
    org1.channels.select('c2')
    await settle()
    netOrg1.subscribed('c2', 2)
    await settle()
    expect(org1.topics.get('c1').main.asOfSeq).toBe(3)

    // Organization switch (or sign-out) closes the Organization session and purges retained windows.
    org1.close()
    expect(org1.topics.get('c1').main.asOfSeq).toBeUndefined()
    expect(org1.topics.get('c1').lines).toEqual([])
    expect(org1.topics.get('c2').lines).toEqual([])

    // New Organization session with the same Channel id starts completely empty.
    const netOrg2 = fakeNetwork()
    const org2 = createSession({ selfId: 'me', onEnded: vi.fn(), ...netOrg2.options('me'), organizationId: 'org-2' })
    try {
      expect(org2.topics.get('c1').main.asOfSeq).toBeUndefined()
      expect(org2.topics.get('c1').lines).toEqual([])
    } finally {
      org2.close()
    }

    // Session replacement (sign-out / account switch) also purges retained windows.
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 2))) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await c.sync.unwatch('A')
      expect(c.topics.get('A').main.asOfSeq).toBe(2)
      await c.sync.replaceSession('other-account')
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('denial: Guest bounds purge revoked public/private Channel windows and deny ungranted public Channels while preserving granted ones', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'guest-1', onEnded: vi.fn(), ...net.options('guest-1'), initialRole: 'guest' })
    try {
      net.timelines.grantedPub = ok(pageFor('grantedPub', 1, 2))
      net.timelines.grantedPriv = ok(pageFor('grantedPriv', 1, 2))
      net.timelines.ungrantedPub = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [
          channel('grantedPub', 'pub-grant'),
          { ...channel('grantedPriv', 'priv-grant'), visibility: 'private' },
        ],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('grantedPub', 2)
      await settle()

      // Switch to grantedPriv -> grantedPub is retained.
      session.channels.select('grantedPriv')
      await settle()
      net.subscribed('grantedPriv', 2)
      await settle()
      expect(session.topics.get('grantedPub').main.asOfSeq).toBe(2)

      // Ungranted public Channel denies Guest and retains nothing.
      session.channels.selectHint('ungrantedPub')
      await settle()
      expect(session.topics.get('ungrantedPub').lines).toEqual([])
      expect(session.topics.get('ungrantedPub').unavailable).toBe(true)

      // Revoking Guest's grant on grantedPub purges its retained window while keeping grantedPriv intact.
      net.event({ type: 'channel_access_revoked', channel_id: 'grantedPub' })
      await settle()
      expect(session.topics.get('grantedPub').main.asOfSeq).toBeUndefined()
      expect(session.topics.get('grantedPub').lines).toEqual([])
      expect(session.topics.get('grantedPriv').main.asOfSeq).toBe(2)

      // Returning to revoked grantedPub shows no retained rows and denies.
      net.timelines.grantedPub = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
      session.channels.selectHint('grantedPub')
      await settle()
      await session.topics.loadMain('grantedPub')
      await settle()
      expect(session.topics.get('grantedPub').lines).toEqual([])
      expect(session.topics.get('grantedPub').unavailable).toBe(true)
    } finally {
      session.close()
    }
  })

  it('regression: C8 history generation change and clamp purge retained windows', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 5))) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 5 })
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(5)

      // C8 Organization history generation change purges both watched B and inactive retained A.
      const rebootstrapB = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(rebootstrapB.promise)
      c.sync.observeHistoryGeneration(GEN_2)
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()
      rebootstrapB.resolve(ok(pageFor('B', 1, 5, GEN_2)))
      await flush()

      // Re-establish A, switch to B, then return to A and receive a C8 clamp (caught_up_seq < after_seq).
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 5, GEN_2))) as typeof c.topicsApi.listTimeline)
      c.handlers.at(-1)!.onReady()
      await flush()
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      await flush()
      c.handlers.at(-1)!.onEvent({ history_generation: GEN_2, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('A')
      expect(c.topics.get('A').main.asOfSeq).toBe(5)

      // Clamp: caught_up_seq (2) < after_seq (5) purges A and triggers re-bootstrap.
      const rebootstrap = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(rebootstrap.promise)
      c.handlers.at(-1)!.onEvent({ history_generation: GEN_2, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
      rebootstrap.resolve(ok(pageFor('A', 1, 2, GEN_2)))
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(2)
    } finally {
      await c.sync.close()
    }
  })

  it('regression: C9 unavailable Channel is not retained on unwatch and C10 purges inactive retained windows', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 3))) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()

      // C9 on watched A -> unwatching A must NOT retain it.
      c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' })
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      await c.sync.unwatch('A')
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Establish retained inactive B while watching C, then trigger C10 (4003).
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 3 })
      await flush()
      await c.sync.unwatch('B')
      await c.sync.watch('C')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'C', caught_up_seq: 3 })
      await flush()
      expect(c.topics.get('B').main.asOfSeq).toBe(3)

      c.handlers[0].onClose(4003)
      await flush()
      // C10 keeps watched C frozen (docs/ui.md §5) but purges inactive retained B immediately.
      expect(c.topics.get('C').main.asOfSeq).toBe(3)
      expect(c.topics.get('C').unavailable).toBe(true)
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('B').lines).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('regression: tombstones delivered on return permanently discard body and mentions from retained windows', async () => {
    const c = topicClient()
    try {
      const m2: Message = {
        ...channelMsg('A', 2),
        body: 'secret @{member:00000000-0000-4000-8000-000000000009}',
        mentions: [{ member_id: '00000000-0000-4000-8000-000000000009', name: 'Alice' }],
      }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        items: [{ kind: 'message', message: channelMsg('A', 1) }, { kind: 'message', message: m2 }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await c.sync.unwatch('A')

      // Return to retained A; replay delivers tombstone for m2 at version 3.
      await c.sync.watch('A')
      const tombstone: Message = {
        ...m2,
        version: 3,
        deleted: true,
        body: undefined,
        mentions: undefined,
      }
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 2, message: tombstone })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()

      const row = c.topics.get('A').lines.find(l => l.kind === 'message' && l.message.id === m2.id)
      expect(row).toBeDefined()
      expect(row?.kind === 'message' && row.message.deleted).toBe(true)
      expect(row?.kind === 'message' && row.message.body).toBeUndefined()
      expect(row?.kind === 'message' && row.message.mentions).toBeUndefined()

      // A stale copy at version 2 cannot resurrect the deleted body or mentions.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 2, message: m2 })
      await flush()
      const afterStale = c.topics.get('A').lines.find(l => l.kind === 'message' && l.message.id === m2.id)
      expect(afterStale?.kind === 'message' && afterStale.message.deleted).toBe(true)
      expect(afterStale?.kind === 'message' && afterStale.message.body).toBeUndefined()
      expect(afterStale?.kind === 'message' && afterStale.message.mentions).toBeUndefined()
    } finally {
      await c.sync.close()
    }
  })
})
