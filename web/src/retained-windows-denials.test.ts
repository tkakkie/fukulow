import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActivity } from './activity'
import * as api from './api'
import type { Channel, MessagePage, Result, TimelinePage, TopicSummaryResponse } from './api'
import { dm } from './dm-test-helpers'
import { INACTIVE_CHANNEL_LIMIT, MAIN_MESSAGE_LIMIT } from './protocol-types'
import { createSession } from './session'
import { flush } from './sync-test-helpers'
import { deferred, ok, summary, topicClient } from './topic-test-helpers'
import { channel, fakeNetwork, record, settle } from './adapter-test-helpers.svelte'
import { GEN, channelMsg, pageFor, establishFreshAccess } from './retained-windows-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('retained inactive projection windows — denials (#1183)', () => {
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
      expect(session.topics.get('c1').lines).toEqual([])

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
      c.sync.channelAccess.revoke('A')
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])

      // Re-grant while away still must not expose pre-revoke rows.
      const freshPage = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(freshPage.promise)
      c.sync.channelAccess.grant('A')
      const watching = c.sync.watch('A')
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

      // Pre-revoke responses arrive late after revoke and re-grant: both are fenced.
      latePage.resolve(ok(pageFor('A', 1, 2)))
      lateSummary.resolve(ok({ history_generation: GEN, as_of_seq: 5, observed_seq: 5, topic: summary('T', 5, 2) }))
      await Promise.all([pendingPage, pendingSummary])
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

      // Fresh authorized read populates the post-grant window.
      freshPage.resolve(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 20,
        observed_seq: 20,
        has_more: false,
        items: [{ kind: 'message', message: channelMsg('A', 20) }],
      }))
      await watching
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

      // Authorized positive control: member retains private Channel window across switch and restores it on subscribed.
      session.channels.select('pub')
      await settle()
      net.subscribed('pub', 0)
      await settle()
      session.channels.select('privAllowed')
      await settle()
      expect(session.topics.get('privAllowed').lines).toEqual([])
      net.subscribed('privAllowed', 2)
      await settle()
      expect(session.topics.get('privAllowed').main.asOfSeq).toBe(2)
      session.channels.select('pub')
      await settle()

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

      // Switch to grantedPriv -> grantedPub is retained inactive (withheld until confirmation).
      session.channels.select('grantedPriv')
      await settle()
      net.subscribed('grantedPriv', 2)
      await settle()
      expect(session.topics.get('grantedPub').lines).toEqual([])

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
      session.channels.select('grantedPriv')
      await settle()
      net.subscribed('grantedPriv', 2)
      await settle()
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

  it('denial: revoke notice absent and warm-return subscription refused (C9) shows no retained rows and purges window', async () => {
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

      // No channel_access_revoked notice arrives (A6-A8). Switch back to A.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').main.loading).toBe(true)

      // Server refuses the new subscription (C9): ambiguous rewatch error disconnects and purges immediately,
      // and refusal on the fresh socket marks A unavailable with no retained rows ever exposed.
      c.handlers[0].onEvent({ type: 'error', channel_id: 'A', code: 'channel_not_found' })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      await vi.advanceTimersByTimeAsync(10_000)
      c.handlers.at(-1)!.onReady()
      await flush()
      c.handlers.at(-1)!.onEvent({ type: 'error', channel_id: 'A', code: 'channel_not_found' })
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').main.loading).toBe(false)

      // Real projection REST 404 right after warm return (before subscribed) purges and must NOT reinsert the withheld window.
      await c.sync.watch('B')
      c.handlers.at(-1)!.onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 3 })
      await c.topics.loadMain('B')
      await flush()
      expect(c.topics.get('B').main.asOfSeq).toBe(3)
      await c.sync.unwatch('B')
      await c.sync.watch('B')
      expect(c.topics.get('B').lines).toEqual([])
      c.topicsApi.listTopics.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'channel_not_found' })
      await c.topics.loadList('B')
      await flush()
      expect(c.topics.get('B').unavailable).toBe(true)
      expect(c.topics.get('B').lines).toEqual([])
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()

      // Reselecting B later must start cold (proving the dropped window was not reinserted into windows).
      await c.sync.watch('B')
      // First subscribed may settle the retired pre-C9 subscription; second confirms the fresh subscription.
      c.handlers.at(-1)!.onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 3 })
      c.handlers.at(-1)!.onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 3 })
      await flush()
      expect(c.topics.get('B').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('B').lines).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('denial: C10 immediately after warm return purges retained window and shows no retained rows', async () => {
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

      // Warm return to A, then C10 (4003) arrives before subscribed confirms access.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      expect(c.topics.get('A').lines).toEqual([])
      c.handlers[0].onClose(4003)
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    } finally {
      await c.sync.close()
    }
  })

  it('denial: revoke while initial request is pending fences non-prefetched main read and purges Topic history sync bodies', async () => {
    const c = topicClient()
    try {
      // Seed sync with a Topic message and a cursor, then drop the main window so a watched window has no asOfSeq.
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        observed_seq: 5,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T', 5, 1), latest_message: channelMsg('A', 5, 'T') } }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      // Unwatch and evict via activityAccess so sync still holds cursor & Topic message body while topics has no asOfSeq.
      await c.sync.unwatch('A')
      c.topics.activityAccess('A')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

      // Start a non-prefetched initial loadMain while A is watched with no asOfSeq.
      const pendingInitial = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(pendingInitial.promise)
      const loadPromise = c.topics.loadMain('A')
      await flush()

      // Revoke fires while the initial request is still pending (still watched, no unwatch).
      c.sync.channelAccess.revoke('A')
      // Topic history must respect the purge marker and not leak cached sync bodies.
      expect(c.topics.get('A').topic('T').messages).toEqual([])

      // Starting loadTopic while purged must also not copy sync bodies into the Topic window.
      const pendingTopic = deferred<Result<MessagePage>>()
      c.topicsApi.listTopicMessages.mockReturnValueOnce(pendingTopic.promise)
      const topicLoad = c.topics.loadTopic('A', 'T')
      await flush()
      expect(c.topics.get('A').topic('T').messages).toEqual([])

      // Late pre-revoke initial main response arrives: must be fenced and must NOT clear purge marker.
      pendingInitial.resolve(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        observed_seq: 5,
        has_more: false,
        items: [{ kind: 'message', message: channelMsg('A', 5) }],
      }))
      await loadPromise
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topic('T').messages).toEqual([])

      pendingTopic.resolve({ ok: false, kind: 'http', status: 404, error: 'channel_not_found' })
      await topicLoad
    } finally {
      await c.sync.close()
    }
  })

  it('denial: private Channel non-member withholds retained rows before subscribed and stays denied on refusal', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.pub1 = ok(pageFor('pub1', 1, 2))
      net.timelines.priv1 = ok(pageFor('priv1', 1, 2))
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [
          channel('pub1', 'general'),
          { ...channel('priv1', 'secret'), visibility: 'private' },
        ],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('pub1', 2)
      await settle()

      // Visit priv1 while a member so its window is retained, then switch back to pub1.
      session.channels.select('priv1')
      await settle()
      net.subscribed('priv1', 2)
      await settle()
      expect(session.topics.get('priv1').lines).toHaveLength(2)

      session.channels.select('pub1')
      await settle()
      net.subscribed('pub1', 2)
      await settle()

      // User loses private membership and list refresh drops priv1 (no revoke notice).
      void session.channels.load()
      await settle()
      net.lists.at(-1)!.resolve(ok({ history_generation: GEN, channels: [channel('pub1', 'general')] }))
      await settle()

      // Returning via URL hint withholds retained rows before subscribed, then denies on C9 refusal.
      session.channels.selectHint('priv1')
      await settle()
      expect(session.topics.get('priv1').lines).toEqual([])
      expect(session.topics.get('priv1').main.loading).toBe(true)
      expect(session.topics.get('priv1').main.asOfSeq).toBeUndefined()

      net.event({ type: 'error', channel_id: 'priv1', code: 'channel_not_found' })
      await settle()
      await vi.advanceTimersByTimeAsync(1_000)
      net.socket.onReady()
      await settle()
      net.event({ type: 'error', channel_id: 'priv1', code: 'channel_not_found' })
      await settle()
      expect(session.topics.get('priv1').lines).toEqual([])
      expect(session.topics.get('priv1').main.asOfSeq).toBeUndefined()
      expect(session.topics.get('priv1').unavailable).toBe(true)
    } finally {
      session.close()
    }
  })

  it('denial: revoked access while confirmation is pending drops retained rows at once for a known-ordinary Channel', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', initialRole: 'member', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.c1 = ok(pageFor('c1', 1, 3))
      net.timelines.c2 = ok(pageFor('c2', 1, 2))
      net.lists[0].resolve(ok({ history_generation: GEN, channels: [channel('c1', 'one'), channel('c2', 'two')] }))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 3)
      await settle()

      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 2)
      await settle()
      await establishFreshAccess(net, [channel('c1', 'one'), channel('c2', 'two')])

      // Switch back to known-ordinary c1: retained rows appear immediately while subscribed is pending.
      session.channels.select('c1')
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(3)
      expect(session.topics.get('c1').main.loading).toBe(false)

      // Access is revoked while confirmation is still pending: retained rows drop at once.
      net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
      await settle()
      expect(session.topics.get('c1').lines).toEqual([])
      expect(session.topics.get('c1').main.asOfSeq).toBeUndefined()
    } finally {
      session.close()
    }
  })

  it('denial: Organization switch while confirmation is pending purges retained rows', async () => {
    const net1 = fakeNetwork()
    const session1 = createSession({ selfId: 'me', initialRole: 'member', onEnded: vi.fn(), ...net1.options('me') })
    const net2 = fakeNetwork()
    const session2 = createSession({ selfId: 'me', initialRole: 'member', onEnded: vi.fn(), ...net2.options('me') })
    try {
      net1.timelines.c1 = ok(pageFor('c1', 1, 3))
      net1.timelines.c2 = ok(pageFor('c2', 1, 2))
      net1.lists[0].resolve(ok({ history_generation: GEN, channels: [channel('c1', 'one'), channel('c2', 'two')] }))
      net1.socket.onReady()
      await settle()
      net1.subscribed('c1', 3)
      await settle()

      session1.channels.select('c2')
      await settle()
      net1.subscribed('c2', 2)
      await settle()
      await establishFreshAccess(net1, [channel('c1', 'one'), channel('c2', 'two')])

      // Switch back to c1 in org-1: retained rows show while confirmation is pending.
      session1.channels.select('c1')
      await settle()
      expect(session1.topics.get('c1').lines).toHaveLength(3)

      // Switch to org-2 before org-1 subscribed confirms: org-1 purges its retained rows and org-2 has none.
      await session1.close()
      expect(session1.topics.get('c1').lines).toEqual([])
      expect(session1.topics.get('c1').main.asOfSeq).toBeUndefined()
      expect(session2.topics.get('c1').lines).toEqual([])
      expect(session2.topics.get('c1').main.asOfSeq).toBeUndefined()
    } finally {
      await session1.close()
      await session2.close()
    }
  })

  it('denial: Guest withholds retained public Channel rows before subscribed and never exposes them on unnotified revoke', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'guest-1', initialRole: 'guest', onEnded: vi.fn(), ...net.options('guest-1') })
    try {
      net.timelines.pub1 = ok(pageFor('pub1', 1, 2))
      net.timelines.pub2 = ok(pageFor('pub2', 1, 2))
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [channel('pub1', 'general'), channel('pub2', 'random')],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('pub1', 2)
      await settle()
      expect(session.topics.get('pub1').lines).toHaveLength(2)

      // Switch to pub2 so pub1 is retained inactive.
      session.channels.select('pub2')
      await settle()
      net.subscribed('pub2', 2)
      await settle()
      expect(session.topics.get('pub2').lines).toHaveLength(2)

      // Return to still-granted pub1 while connected: Guest must withhold retained rows until subscribed confirms.
      session.channels.select('pub1')
      await settle()
      expect(session.topics.get('pub1').awaitingConfirmation).toBe(true)
      expect(session.topics.get('pub1').lines).toEqual([])
      expect(session.topics.get('pub1').main.loading).toBe(true)
      net.subscribed('pub1', 2)
      await settle()
      expect(session.topics.get('pub1').awaitingConfirmation).toBe(false)
      expect(session.topics.get('pub1').lines).toHaveLength(2)

      // Leave pub1 again, then Guest loses grant to pub1 with no revoke notice and switches back to pub1.
      session.channels.select('pub2')
      await settle()
      net.subscribed('pub2', 2)
      await settle()

      session.channels.select('pub1')
      await settle()
      expect(session.topics.get('pub1').awaitingConfirmation).toBe(true)
      expect(session.topics.get('pub1').lines).toEqual([])
      expect(session.topics.get('pub1').main.loading).toBe(true)

      // Subscription is refused (C9): retained rows never appeared and stay empty.
      net.timelines.pub1 = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
      net.event({ type: 'error', channel_id: 'pub1', code: 'channel_not_found' })
      await settle()
      await vi.advanceTimersByTimeAsync(1_000)
      net.socket.onReady()
      await settle()
      net.event({ type: 'error', channel_id: 'pub1', code: 'channel_not_found' })
      await settle()
      expect(session.topics.get('pub1').lines).toEqual([])
      expect(session.topics.get('pub1').unavailable).toBe(true)
    } finally {
      session.close()
    }
  })

  it('denial: stale cached Role or Channel metadata withholds retained public rows until subscribed', async () => {
    const meSpy = vi.spyOn(api, 'getOrganizationMe').mockImplementation(() => new Promise(() => {}))
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', initialRole: 'member', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.pub1 = ok(pageFor('pub1', 1, 2))
      net.timelines.pub2 = ok(pageFor('pub2', 1, 1))
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [channel('pub1', 'general'), channel('pub2', 'random')],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('pub1', 2)
      await settle()

      session.channels.select('pub2')
      await settle()
      net.subscribed('pub2', 1)
      await settle()

      // members_changed invalidates cached Role (potential demotion); switch-back must withhold until subscribed.
      net.event({ type: 'members_changed' })
      await settle()
      session.channels.select('pub1')
      await settle()
      expect(session.topics.get('pub1').awaitingConfirmation).toBe(true)
      expect(session.topics.get('pub1').lines).toEqual([])
      expect(session.topics.get('pub1').main.loading).toBe(true)

      net.subscribed('pub1', 2)
      await settle()
      expect(session.topics.get('pub1').lines).toHaveLength(2)
    } finally {
      session.close()
      meSpy.mockRestore()
    }
  })

  it('denial: unobserved demotion or Organization removal without notice withholds retained public rows and never exposes them', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', initialRole: 'member', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.pub1 = ok(pageFor('pub1', 1, 2))
      net.timelines.pub2 = ok(pageFor('pub2', 1, 1))
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [channel('pub1', 'general'), channel('pub2', 'random')],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('pub1', 2)
      await settle()
      expect(session.topics.get('pub1').lines).toHaveLength(2)

      // Leave pub1 for pub2. Server demotes member or removes from Organization and NO notice arrives.
      session.channels.select('pub2')
      await settle()
      net.subscribed('pub2', 1)
      await settle()

      // Track whether any retained row ever appears on pub1 after returning.
      let sawRowsOnReturn = false
      const unsub = session.topics.subscribe(() => {
        if (session.topics.get('pub1').lines.length > 0) sawRowsOnReturn = true
      }, 'pub1')
      try {
        session.channels.select('pub1')
        await settle()
        expect(session.topics.get('pub1').awaitingConfirmation).toBe(true)
        expect(session.topics.get('pub1').lines).toEqual([])
        expect(session.topics.get('pub1').main.loading).toBe(true)

        // Server refuses subscription (C9 after unobserved demotion + revoke): rows never appear.
        net.timelines.pub1 = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
        net.event({ type: 'error', channel_id: 'pub1', code: 'channel_not_found' })
        await settle()
        await vi.advanceTimersByTimeAsync(1_000)
        net.socket.onReady()
        await settle()
        net.event({ type: 'error', channel_id: 'pub1', code: 'channel_not_found' })
        await settle()
        expect(sawRowsOnReturn).toBe(false)
        expect(session.topics.get('pub1').lines).toEqual([])
        expect(session.topics.get('pub1').unavailable).toBe(true)
      } finally {
        unsub()
      }
    } finally {
      session.close()
    }
  })

  it('denial: evicted DM window still withholds cached Messages before subscribed and never exposes them when denied', async () => {
    const net = fakeNetwork()
    const dm1 = dm('dm1', { history_generation: GEN, as_of_seq: 2, read_seq: 2, main_unread_count: 0, unread_count: 0 })
    const dmMsgs = [
      { ...record(1, 'dm1'), id: 'dm1-m1', body: 'first dm secret', sender: 'peer' },
      { ...record(2, 'dm1'), id: 'dm1-m2', body: 'second dm secret', sender: 'peer' },
    ]
    net.pages.dm1 = ok({ history_generation: GEN, as_of_seq: 2, observed_seq: 2, has_more: false, messages: dmMsgs })
    net.timelines.c1 = ok(pageFor('c1', 1, 2))
    const session = createSession({
      selfId: 'me',
      initialRole: 'admin',
      onEnded: vi.fn(),
      ...net.options('me'),
      dmsApi: {
        changes: async ({ lane }) => ok({ dms: [{ id: dm1.id, kind: dm1.kind, peer: dm1.peer }], next_cursor: lane, caught_up: true }),
        list: async () => ok({ history_generation: GEN, dms: [dm1], next_cursor: null }),
        open: async () => ok(dm1),
      },
    })
    try {
      net.lists[0].resolve(ok({ history_generation: GEN, channels: [channel('c1', 'general')] }))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 2)
      await settle()
      net.event({ type: 'activity_ready' })
      await vi.advanceTimersByTimeAsync(1_000)
      await settle()
      expect(session.dms?.get().rows.map(r => r.identity.id)).toEqual(['dm1'])

      // Open DM dm1 and confirm subscription so sync holds its cached Messages.
      session.channels.selectHint('dm1')
      await settle()
      net.subscribed('dm1', 2)
      await settle()
      expect(session.topics.get('dm1').lines).toHaveLength(2)

      // Leave dm1 for c1, then evict inactive projection windows via a Search reservation.
      session.channels.select('c1')
      await settle()
      net.subscribed('c1', 2)
      await settle()
      session.topics.reserveSearch('c1', 'main', MAIN_MESSAGE_LIMIT)
      session.topics.reserveSearch(undefined, 'main', 0)
      await settle()
      expect(session.sync.get().channels.dm1?.messages.length).toBeGreaterThan(0)

      // Return to dm1: cached DM rows must stay withheld before subscribed even after window eviction.
      let sawDmRows = false
      const unsub = session.topics.subscribe(() => {
        if (session.topics.get('dm1').lines.length > 0) sawDmRows = true
      }, 'dm1')
      try {
        session.channels.selectHint('dm1')
        await settle()
        expect(session.topics.get('dm1').awaitingConfirmation).toBe(true)
        expect(session.topics.get('dm1').lines).toEqual([])
        expect(session.topics.get('dm1').main.loading).toBe(true)

        // Server refuses dm1 subscription (C9): cached DM rows never appear.
        net.pages.dm1 = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
        net.event({ type: 'error', channel_id: 'dm1', code: 'channel_not_found' })
        await settle()
        await vi.advanceTimersByTimeAsync(1_000)
        net.socket.onReady()
        await settle()
        net.event({ type: 'error', channel_id: 'dm1', code: 'channel_not_found' })
        await settle()
        expect(sawDmRows).toBe(false)
        expect(session.topics.get('dm1').lines).toEqual([])
        expect(session.topics.get('dm1').unavailable).toBe(true)
      } finally {
        unsub()
      }
    } finally {
      session.close()
    }
  })
})
