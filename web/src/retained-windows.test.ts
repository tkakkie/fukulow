import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActivity } from './activity'
import * as api from './api'
import type { Channel, ChannelEventPage, ChannelList, Identity, Message, MessagePage, Result, TimelinePage, TopicSummaryResponse, UnreadChannel } from './api'
import { dm } from './dm-test-helpers'
import { startInitialTimeline } from './initial-timeline'
import { INACTIVE_CHANNEL_LIMIT, MAIN_MESSAGE_LIMIT } from './protocol-types'
import { createSession } from './session'
import { flush } from './sync-test-helpers'
import { deferred, msg, ok, summary, topicClient } from './topic-test-helpers'
import { createTopicSync } from './topic-sync'
import { createTopics } from './topics'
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
    authors: { identities: [] },
    history_generation: generation,
    as_of_seq: from + count - 1,
    has_more: from > 1,
    items,
  }
}

const memberIdentity = (role: api.Role = 'member'): Identity => ({
  organization: {
    organization_id: 'org-1',
    name: 'Org 1',
    capabilities: {
      can_create_channels: { allowed: role !== 'guest' },
      can_invite: { allowed: role === 'owner' || role === 'admin' },
      can_deactivate_members: { allowed: role === 'owner' || role === 'admin' },
      can_manage_roles: { allowed: role === 'owner' || role === 'admin' },
    },
  },
  member: { id: 'me', name: '自分', role },
})

async function establishFreshAccess(net: ReturnType<typeof fakeNetwork>, channels: Channel[], role: api.Role = 'member') {
  const meSpy = vi.spyOn(api, 'getOrganizationMe').mockResolvedValueOnce(ok(memberIdentity(role)))
  try {
    const listsBefore = net.lists.length
    net.event({ type: 'members_changed' })
    net.event({ type: 'channel_list_changed' })
    await vi.advanceTimersByTimeAsync(250)
    await settle()
    if (net.lists.length > listsBefore) {
      net.lists.at(-1)!.resolve(ok({ history_generation: GEN, channels }))
    }
    await settle()
  } finally {
    meSpy.mockRestore()
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('retained inactive projection windows (#1183)', () => {
  it('switch-back reuses retained windows without listTimeline and reconciles replay', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok({
        authors: { identities: [] },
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
      // Before subscribed confirms authorization, retained rows are withheld and no listTimeline fires.
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').main.loading).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])

      // Subscription replays new message after cursor and confirms authorization; retained + replayed rows appear without refetching listTimeline.
      c.topicsApi.getTopicSummary.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 10,
        topic: { ...summary('T', 10, 3), latest_message: channelMsg('A', 10, 'T') },
      }))
      const replayed = channelMsg('A', 11)
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 11, message: replayed })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 11 })
      await flush()
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topics.get('A').main.asOfSeq).toBe(10)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([8, 10, 11])
      expect(c.topics.hasActivitySummary('A', 'T')).toBe(true)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('LRU eviction keeps MAIN_MESSAGE_LIMIT and INACTIVE_CHANNEL_LIMIT', async () => {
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
      // Only the 5 most recently unwatched channels (c2..c6) retain asOfSeq after confirmation; c0 and c1 were evicted.
      const callsAfterSmall = c.topicsApi.listTimeline.mock.calls.length
      for (const ch of ['c0', 'c1']) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 5 })
        await flush()
        expect(c.topics.get(ch).main.asOfSeq).toBeUndefined()
        await c.sync.unwatch(ch)
      }
      for (const ch of smallChannels.slice(smallChannels.length - INACTIVE_CHANNEL_LIMIT)) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 5 })
        await flush()
        expect(c.topics.get(ch).main.asOfSeq).toBe(5)
        await c.sync.unwatch(ch)
      }
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsAfterSmall)

      // 2) Eviction by MAIN_MESSAGE_LIMIT (400 records shared across watched + inactive windows).
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok(pageFor(ch, 1, 200))) as typeof c.topicsApi.listTimeline)
      for (const ch of ['bigA', 'bigB']) {
        await c.sync.watch(ch)
        c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: ch, caught_up_seq: 200 })
        await flush()
        await c.sync.unwatch(ch)
      }

      // Loading bigC (100) pushes total to 500 > 400 -> evicts LRU inactive bigA (200), keeping bigB (200) + bigC (100) = 300.
      c.topicsApi.listTimeline.mockImplementationOnce((async (ch = 'A') => ok(pageFor(ch, 1, 100))) as typeof c.topicsApi.listTimeline)
      await c.sync.watch('bigC')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigC', caught_up_seq: 100 })
      await flush()
      expect(c.topics.get('bigC').main.asOfSeq).toBe(100)
      await c.sync.unwatch('bigC')

      // bigA was evicted (cold on return); bigB and bigC were retained (warm on return) within the shared cap.
      const callsBeforeVerify = c.topicsApi.listTimeline.mock.calls.length
      let totalHeld = 0
      await c.sync.watch('bigA')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigA', caught_up_seq: 200 })
      await flush()
      expect(c.topics.get('bigA').main.asOfSeq).toBeUndefined()
      totalHeld += c.topics.get('bigA').lines.length
      await c.sync.unwatch('bigA')

      await c.sync.watch('bigB')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigB', caught_up_seq: 200 })
      await flush()
      expect(c.topics.get('bigB').main.asOfSeq).toBe(200)
      expect(c.topics.get('bigB').lines.length).toBe(200)
      totalHeld += c.topics.get('bigB').lines.length
      await c.sync.unwatch('bigB')

      await c.sync.watch('bigC')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'bigC', caught_up_seq: 100 })
      await flush()
      expect(c.topics.get('bigC').main.asOfSeq).toBe(100)
      expect(c.topics.get('bigC').lines.length).toBe(100)
      totalHeld += c.topics.get('bigC').lines.length
      await c.sync.unwatch('bigC')

      expect(totalHeld).toBeLessThanOrEqual(MAIN_MESSAGE_LIMIT)
      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(callsBeforeVerify)
    } finally {
      await c.sync.close()
    }
  })

  it('disconnect purges retained windows and shows none during or after reconnect', async () => {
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
      lateSummary.resolve(ok({ history_generation: GEN, as_of_seq: 5, topic: summary('T', 5, 2) }))
      await Promise.all([pendingPage, pendingSummary])
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()

      // Fresh authorized read populates the post-grant window.
      freshPage.resolve(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 20,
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

  it('regression: C8 generation change and clamp purge retained windows', async () => {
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
      expect(c.topics.get('A').lines).toEqual([])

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
        authors: { identities: [] },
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

  it('issues zero getTopicSummary reads on switch-back when no Topic changed in the gap', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        has_more: false,
        items: [
          { kind: 'message' as const, message: channelMsg(ch, 6) },
          { kind: 'topic' as const, topic: { ...summary('T1', 8, 2), latest_message: channelMsg(ch, 8, 'T1') } },
          { kind: 'topic' as const, topic: { ...summary('T2', 9, 3), latest_message: channelMsg(ch, 9, 'T2') } },
          { kind: 'topic' as const, topic: { ...summary('T3', 10, 4), latest_message: channelMsg(ch, 10, 'T3') } },
        ],
      })) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
      await flush()

      // Switch back to A with no Topic changes in the gap (caught_up_seq stays 10).
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(0)
      expect(c.topics.hasActivitySummary('A', 'T1')).toBe(true)
      expect(c.topics.hasActivitySummary('A', 'T2')).toBe(true)
      expect(c.topics.hasActivitySummary('A', 'T3')).toBe(true)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('issues exactly one getTopicSummary read on switch-back when one Topic changed in the gap', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        has_more: false,
        items: [
          { kind: 'message' as const, message: channelMsg(ch, 6) },
          { kind: 'topic' as const, topic: { ...summary('T1', 8, 2), latest_message: channelMsg(ch, 8, 'T1') } },
          { kind: 'topic' as const, topic: { ...summary('T2', 9, 3), latest_message: channelMsg(ch, 9, 'T2') } },
          { kind: 'topic' as const, topic: { ...summary('T3', 10, 4), latest_message: channelMsg(ch, 10, 'T3') } },
        ],
      })) as typeof c.topicsApi.listTimeline)
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 10 })
      await flush()

      c.topicsApi.getTopicSummary.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 11,
        topic: { ...summary('T2', 11, 4), latest_message: channelMsg('A', 11, 'T2') },
      }))

      // Return to A: only T2 advanced in the gap (seq 11); T1 and T3 are untouched.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 11, message: channelMsg('A', 11, 'T2') })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 11 })
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(2)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(1)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledWith('A', 'T2', expect.anything())
      expect(c.topics.get('A').topics.find(t => t.topicId === 'T2')?.baseline?.summary.message_count).toBe(4)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('shows retained rows immediately before subscribed for a known-ordinary public Channel while withholding private Channels', async () => {
    const net = fakeNetwork()
    const session = createSession({ selfId: 'me', initialRole: 'member', onEnded: vi.fn(), ...net.options('me') })
    try {
      net.timelines.pub1 = ok(pageFor('pub1', 1, 3))
      net.timelines.priv1 = ok(pageFor('priv1', 1, 2))
      net.timelines.pub2 = ok(pageFor('pub2', 1, 1))
      net.lists[0].resolve(ok({
        history_generation: GEN,
        channels: [
          channel('pub1', 'general'),
          { ...channel('priv1', 'secret'), visibility: 'private' },
          channel('pub2', 'random'),
        ],
      }))
      net.socket.onReady()
      await settle()
      net.subscribed('pub1', 3)
      await settle()
      expect(session.topics.get('pub1').lines).toHaveLength(3)

      // Visit priv1 then pub2 so both pub1 and priv1 are retained inactive.
      session.channels.select('priv1')
      await settle()
      net.subscribed('priv1', 2)
      await settle()
      expect(session.topics.get('priv1').lines).toHaveLength(2)

      session.channels.select('pub2')
      await settle()
      net.subscribed('pub2', 1)
      await settle()

      // Establish fresh non-Guest Role and public Channel list after leaving pub1.
      await establishFreshAccess(net, [
        channel('pub1', 'general'),
        { ...channel('priv1', 'secret'), visibility: 'private' },
        channel('pub2', 'random'),
      ])

      // Switch back to known-ordinary public pub1: retained rows show immediately before subscribed with no loading state.
      session.channels.select('pub1')
      await settle()
      expect(session.topics.get('pub1').main.asOfSeq).toBe(3)
      expect(session.topics.get('pub1').main.loading).toBe(false)
      expect(session.topics.get('pub1').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([1, 2, 3])
      net.subscribed('pub1', 3)
      await settle()

      // Switch back to private priv1: retained rows stay withheld (loading) until subscribed confirms.
      session.channels.select('priv1')
      await settle()
      expect(session.topics.get('priv1').main.asOfSeq).toBeUndefined()
      expect(session.topics.get('priv1').main.loading).toBe(true)
      expect(session.topics.get('priv1').lines).toEqual([])
      net.subscribed('priv1', 2)
      await settle()
      expect(session.topics.get('priv1').main.asOfSeq).toBe(2)
      expect(session.topics.get('priv1').main.loading).toBe(false)
      expect(session.topics.get('priv1').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([1, 2])
    } finally {
      session.close()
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

  it('withholds retained Topic summaries during warm-return REST bootstrap until subscription confirms', async () => {
    const c = topicClient()
    try {
      // Seed A with an empty main timeline (so sync body cache is empty while cursor=10) and a Topic summary in baselines.
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        has_more: false,
        items: [],
      }))
      c.topicsApi.listTopics.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 10,
        has_more: false,
        topics: [{ ...summary('T_old', 9, 2), latest_message: channelMsg('A', 9, 'T_old') }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 10 })
      await flush()
      await c.topics.loadList('A')
      await flush()
      expect(c.topics.get('A').topics.map(t => t.topicId)).toEqual(['T_old'])
      expect(c.sync.get().channels['A']?.messages).toEqual([])

      // Unwatch A -> retained window is withheld on warm return.
      await c.sync.unwatch('A')

      // Warm return to A: a REST bootstrap arrives with a fresh page omitting T_old BEFORE subscribed confirms.
      c.listMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 12,
        has_more: false,
        messages: [channelMsg('A', 12)],
      }))
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 12,
        has_more: false,
        items: [{ kind: 'message', message: channelMsg('A', 12) }],
      }))
      await c.sync.watch('A')
      await c.topics.bootstrap('A')
      await flush()

      // Before subscribed confirms, retained summaries (T_old) and rows must stay withheld.
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').main.loading).toBe(true)

      // Once subscribed confirms, the window reveals.
      c.topicsApi.getTopicSummary.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'topic_not_found' })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 12 })
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(12)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.created_seq : l.position)).toEqual([12])
    } finally {
      await c.sync.close()
    }
  })

  it('stalled confirmation retry reloads via authorized read or fails', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 3)))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()
      await c.sync.unwatch('A')

      // 1) Warm return with socket open and stalled confirmation; Retry recovers with fresh authorized page.
      await c.sync.watch('A')
      expect(c.topics.get('A').main.loading).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])

      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 4)))
      expect(await c.topics.loadMain('A')).toBe(true)
      await flush()
      expect(c.topics.get('A').main.asOfSeq).toBe(4)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines).toHaveLength(4)

      // 2) Warm return with stalled confirmation; Retry hitting network failure surfaces retryable error.
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 4 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('A')
      expect(c.topics.get('A').main.loading).toBe(true)

      c.topicsApi.listTimeline.mockResolvedValueOnce({ ok: false, kind: 'network' })
      expect(await c.topics.loadMain('A')).toBe(false)
      await flush()
      expect(c.topics.get('A').main.error).toBe(true)
      expect(c.topics.get('A').main.loading).toBe(false)
      expect(c.topics.get('A').lines).toEqual([])

      // 3) Warm return with stalled confirmation; Retry hitting C9 denial marks Channel unavailable with no retained rows.
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 4)))
      expect(await c.topics.loadMain('A')).toBe(true)
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 4 })
      await flush()
      await c.sync.unwatch('A')
      await c.sync.watch('A')
      expect(c.topics.get('A').main.loading).toBe(true)

      c.topicsApi.listTimeline.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'channel_not_found' })
      expect(await c.topics.loadMain('A')).toBe(false)
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
    } finally {
      await c.sync.close()
    }
  })

  it('regression: channel_access_revoked on a watched open Topic keeps displayed messages visible during C9 and purges on unwatch', async () => {
    const c = topicClient()
    try {
      const topicMsg = channelMsg('A', 2, 'T')
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T', 2, 1), latest_message: topicMsg } }],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        messages: [topicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await c.topics.loadTopic('A', 'T')
      await flush()
      expect(c.topics.get('A').topic('T').messages.map(m => m.id)).toEqual([topicMsg.id])

      // Removing a member delivers both channel_access_revoked and channel_access_lost while the Topic is open.
      c.sync.channelAccess.revoke('A')
      c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' })
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').topic('T').messages.map(m => m.id)).toEqual([topicMsg.id])

      // Navigating away purges the revoked window so it is not retained.
      await c.sync.unwatch('A')
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').topic('T').messages).toEqual([])
    } finally {
      await c.sync.close()
    }
  })

  it('denial: between A9 revoke and C9, new Channel reads return no pre-revoke data while only the open Topic stays frozen', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const mainMsg: Message = { ...channelMsg('A', 1), body: 'pre-revoke main body' }
      const openTopicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'pre-revoke open topic body' }
      const otherTopicMsg: Message = { ...channelMsg('A', 3, 'T2'), body: 'pre-revoke other topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 3,
        has_more: false,
        items: [
          { kind: 'message', message: mainMsg },
          { kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: openTopicMsg } },
          { kind: 'topic', topic: { ...summary('T2', 3, 1), latest_message: otherTopicMsg } },
        ],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 3,
        has_more: false,
        messages: [openTopicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 3 })
      await flush()
      await c.topics.loadTopic('A', 'T1')
      await flush()
      expect(c.topics.get('A').lines).toHaveLength(3)
      expect(c.topics.get('A').topics).toHaveLength(2)
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // A9 revoke arrives before C9 (channel_access_lost is NOT delivered yet).
      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      // Only the already-displayed open Topic stays frozen; main window, Topic lines, summaries, other Topics, and countMessages expose no pre-revoke data.
      expect(c.topics.get('A').unavailable).toBe(false)
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect(c.topics.get('A').topic('T2').messages).toEqual([])
      expect([...c.topics.countMessages('A')].flatMap(iter => [...iter])).toEqual([])

      // Cached Topic summary reads must return no pre-revoke baseline or latest_message.
      const cachedT1 = await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)
      const cachedT2 = await c.topics.readTopicSummary('A', 'T2', { asOfSeq: 0, readSeq: 0, after: 0 }, true)
      expect(cachedT1).toBeUndefined()
      expect(cachedT2).toBeUndefined()

      // Other new reads of the Channel are fenced until C9 or re-grant.
      const summaryRes = await c.topics.activitySummary('A', 'T1')
      expect(summaryRes.ok).toBe(false)
      await c.topics.loadSummary('A', 'T1')
      await c.topics.ensureSummary('A', 'T2')
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T2')
      await c.topics.loadTopicLatest('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').topic('T2').messages).toEqual([])
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // Incoming sync events between A9 and C9 do not repopulate the revoked window.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 4, message: channelMsg('A', 4) })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // Re-grant drops the frozen pre-revoke window and allows fresh authorized reads.
      const freshMsg: Message = { ...channelMsg('A', 10), body: 'post-regrant body' }
      const freshPage = deferred<Result<TimelinePage>>()
      c.topicsApi.listTimeline.mockReturnValueOnce(freshPage.promise)
      c.sync.channelAccess.grant('A')
      expect(c.topics.get('A').topic('T1').messages).toEqual([])
      expect(c.topics.get('A').lines).toEqual([])
      freshPage.resolve(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: A9 revoke on watched main timeline with no open Topic fences reads, cached summaries, and live or replay records until C9 or re-grant', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const mainMsg: Message = { ...channelMsg('A', 1), body: 'pre-revoke main body' }
      const topicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'pre-revoke topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        items: [
          { kind: 'message', message: mainMsg },
          { kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: topicMsg } },
        ],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      expect(c.topics.get('A').lines).toHaveLength(2)

      // Start an in-flight gap fill before A9 revoke so its late response is also tested between A9 and C9.
      const pendingGapFill = deferred<Result<ChannelEventPage>>()
      c.listChannelEvents.mockReturnValueOnce(pendingGapFill.promise)
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 4, message: channelMsg('A', 4) })
      await vi.advanceTimersByTimeAsync(150)
      await flush()
      expect(c.listChannelEvents).toHaveBeenCalledTimes(1)

      // A9 revoke on watched main timeline with no open Topic.
      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').main.asOfSeq).toBeUndefined()
      expect([...c.topics.countMessages('A')].flatMap(iter => [...iter])).toEqual([])

      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect((await c.topics.activitySummary('A', 'T1')).ok).toBe(false)
      await c.topics.loadSummary('A', 'T1')
      await c.topics.ensureSummary('A', 'T1')
      await c.topics.retrySummary('A', 'T1')
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadTopicLatest('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      // Live Creates, subscription replay, and in-flight gap-fill responses between A9 and C9 must not update topics state.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 5, message: channelMsg('A', 5) })
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 6, message: channelMsg('A', 6, 'T1') })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      pendingGapFill.resolve(ok({
        history_generation: GEN,
        events: [
          { type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3) },
          { type: 'message', kind: 'create', seq: 4, message: channelMsg('A', 4, 'T1') },
        ],
        has_more: false,
      }))
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').topic('T1').messages).toEqual([])

      // Re-grant reopens fresh authorized reads.
      const freshMsg: Message = { ...channelMsg('A', 10), body: 'post-regrant' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      c.sync.channelAccess.grant('A')
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: A9 revoke while Topic load is pending fences its late response, subsequent reads, and incoming records', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const topicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'pending topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: topicMsg } }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      // Start Topic load so T1 is pending (not yet initialized) when A9 arrives.
      const pendingTopic = deferred<Result<MessagePage>>()
      c.topicsApi.listTopicMessages.mockReturnValueOnce(pendingTopic.promise)
      const topicLoad = c.topics.loadTopic('A', 'T1')
      await flush()
      expect(c.topics.get('A').topic('T1').initialized).toBe(false)

      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      // Late pre-revoke Topic response arrives and must not publish.
      pendingTopic.resolve(ok({
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        messages: [topicMsg],
      }))
      await topicLoad
      await flush()
      expect(c.topics.get('A').topic('T1').messages).toEqual([])
      expect(c.topics.get('A').topic('T1').initialized).toBe(false)

      // Subsequent reads must stay fenced until C9 or re-grant.
      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect(await c.topics.loadMain('A')).toBe(false)
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadSummary('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      // Incoming records must not be applied to topics state.
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3, 'T1') })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topic('T1').messages).toEqual([])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: A9 revoke when Channel has no window fences subsequent reads and incoming records until C9 or re-grant', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok(pageFor('A', 1, 2)))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      // Drop A's window while unwatched, then re-watch A without creating a topics window.
      await c.sync.unwatch('A')
      c.topics.activityAccess('A')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      // A9 revoke arrives while A has no window in topics.
      c.sync.channelAccess.revoke('A')
      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect((await c.topics.activitySummary('A', 'T1')).ok).toBe(false)
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadSummary('A', 'T1')
      await c.topics.ensureSummary('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3) })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])

      // Re-grant clears the per-Channel revoke even when no window existed.
      const freshMsg: Message = { ...channelMsg('A', 10), body: 'regranted' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 10,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      c.sync.channelAccess.grant('A')
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: epoch change between A9 revoke and C9 keeps Channel reads and incoming records fenced until C9 or re-grant', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const openTopicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'frozen topic body' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: openTopicMsg } }],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        messages: [openTopicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await c.topics.loadTopic('A', 'T1')
      await flush()
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // A9 revoke arrives before C9.
      c.sync.channelAccess.revoke('A')
      const epochBefore = c.sync.get().historyEpoch

      // Trigger an Organization history epoch change between A9 and C9; the frozen open Topic stays displayed until C9.
      c.sync.observeHistoryGeneration(GEN_2)
      await flush()
      expect(c.sync.get().historyEpoch).toBeGreaterThan(epochBefore)

      const timelineCalls = c.topicsApi.listTimeline.mock.calls.length
      const listCalls = c.topicsApi.listTopics.mock.calls.length
      const topicMsgCalls = c.topicsApi.listTopicMessages.mock.calls.length
      const summaryCalls = c.topicsApi.getTopicSummary.mock.calls.length

      // Reads and incoming records stay fenced until C9 or re-grant while the already-displayed open Topic stays frozen.
      expect(await c.topics.readTopicSummary('A', 'T1', { asOfSeq: 0, readSeq: 0, after: 0 }, true)).toBeUndefined()
      expect((await c.topics.activitySummary('A', 'T1')).ok).toBe(false)
      expect(await c.topics.loadMain('A')).toBe(false)
      expect(await c.topics.loadMainLatest('A')).toBeUndefined()
      await c.topics.loadList('A')
      await c.topics.loadTopic('A', 'T1')
      await c.topics.loadSummary('A', 'T1')
      await flush()

      expect(c.topicsApi.listTimeline).toHaveBeenCalledTimes(timelineCalls)
      expect(c.topicsApi.listTopics).toHaveBeenCalledTimes(listCalls)
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(topicMsgCalls)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(summaryCalls)

      c.handlers.at(-1)!.onEvent({ type: 'message', kind: 'create', seq: 3, message: channelMsg('A', 3, null, GEN_2) })
      await flush()
      expect(c.topics.get('A').lines).toEqual([])
      expect(c.topics.get('A').topics).toEqual([])
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // C9 arrives, keeping the frozen open Topic visible, then re-grant reopens reads.
      await c.sync.channelUnavailable('A')
      await flush()
      expect(c.topics.get('A').unavailable).toBe(true)
      expect(c.topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      const freshMsg: Message = { ...channelMsg('A', 20, null, GEN_2), body: 'post-c9-regrant' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN_2,
        as_of_seq: 20,
        has_more: false,
        items: [{ kind: 'message', message: freshMsg }],
      }))
      c.sync.channelAccess.grant('A')
      await c.sync.watch('A')
      c.handlers.at(-1)!.onReady()
      c.handlers.at(-1)!.onEvent({ history_generation: GEN_2, type: 'subscribed', channel_id: 'A', caught_up_seq: 20 })
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'message' ? l.message.id : l.topicId)).toEqual([freshMsg.id])
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('denial: cold-start A9 revoke during early Timeline fences Topic reads and late pre-revoke ACK', async () => {
    const earlyRead = deferred<Result<TimelinePage>>()
    const early = startInitialTimeline({
      organizationId: 'o',
      channelHint: 'A',
      accountSignal: new AbortController().signal,
      load: () => earlyRead.promise,
      onEnded: vi.fn(),
      onUnavailable: vi.fn(),
    })
    const net = fakeNetwork()
    const sendAck = deferred<Result<Message>>()
    const rawSyncApi = net.options('me').sync!.api!
    const topicsApi = {
      ...net.options('me').topicsApi!,
      listTimeline: vi.fn(net.options('me').topicsApi!.listTimeline),
      listTopics: vi.fn(net.options('me').topicsApi!.listTopics),
      listTopicMessages: vi.fn(net.options('me').topicsApi!.listTopicMessages),
      getTopicSummary: vi.fn(net.options('me').topicsApi!.getTopicSummary),
    }
    const { sync, topics } = createTopicSync({
      selfId: 'me',
      ...net.options('me').sync,
      api: { ...rawSyncApi, sendMessage: vi.fn(() => sendAck.promise) },
      topicsApi,
      initialTimeline: early,
    })
    try {
      await sync.start()
      net.socket.onReady()
      const watchPromise = sync.watch('A')
      await flush()
      const sending = sync.getTimeline('A').send('pre-revoke send')
      await flush()

      // A9 revoke arrives while early Timeline and pre-revoke send are both pending.
      sync.channelAccess.revoke('A')
      early.discard('A')
      await flush()

      // Unrelated Topic reads stay fenced.
      await topics.loadList('A')
      await topics.loadTopic('A', 'T1')
      await topics.loadSummary('A', 'T1')
      await flush()
      expect(topicsApi.listTimeline).not.toHaveBeenCalled()
      expect(topicsApi.listTopics).not.toHaveBeenCalled()
      expect(topicsApi.listTopicMessages).not.toHaveBeenCalled()
      expect(topicsApi.getTopicSummary).not.toHaveBeenCalled()

      // Late pre-revoke ACK and early Timeline response must not appear in the main projection.
      sendAck.resolve(ok({ ...channelMsg('A', 9), sender: 'me', body: 'pre-revoke send' }))
      earlyRead.resolve(ok(pageFor('A', 1, 2)))
      await Promise.all([watchPromise, sending])
      await flush()
      expect(topics.get('A').lines).toEqual([])
      expect(topics.get('A').main.asOfSeq).toBeUndefined()
    } finally {
      await sync.close()
    }
  })

  it('denial: versionEpoch change between A9 revoke and C9 preserves the already-displayed frozen open Topic until C9', async () => {
    const c = topicClient()
    let extraVersionEpoch = 0
    const listeners = new Set<Parameters<typeof c.sync.subscribe>[0]>()
    const syncProxy = {
      ...c.sync,
      get() {
        const state = c.sync.get()
        if (extraVersionEpoch === 0 || !state.channels['A']) return state
        return {
          ...state,
          channels: {
            ...state.channels,
            A: { ...state.channels['A'], versionEpoch: state.channels['A'].versionEpoch + extraVersionEpoch },
          },
        }
      },
      subscribe(listener: Parameters<typeof c.sync.subscribe>[0]) {
        listeners.add(listener)
        const off = c.sync.subscribe(listener)
        return () => { listeners.delete(listener); off() }
      },
    }
    const topics = createTopics(syncProxy, { api: c.topicsApi, channelAccess: c.sync.channelAccess })
    try {
      const openTopicMsg: Message = { ...channelMsg('A', 2, 'T1'), body: 'frozen across versionEpoch' }
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: openTopicMsg } }],
      }))
      c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        messages: [openTopicMsg],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()
      await topics.loadTopic('A', 'T1')
      await flush()
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // A9 revoke freezes the already-displayed open Topic.
      c.sync.channelAccess.revoke('A')
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])

      // versionEpoch advances between A9 and C9: the frozen open Topic must stay displayed until C9.
      extraVersionEpoch = 1
      for (const listener of listeners) listener(new Set(['A']))
      await flush()
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])
      expect(topics.get('A').lines).toEqual([])

      // C9 arrives and still keeps the frozen open Topic visible until unwatch.
      c.handlers[0].onEvent({ type: 'channel_access_lost', channel_id: 'A' })
      await flush()
      expect(topics.get('A').unavailable).toBe(true)
      expect(topics.get('A').topic('T1').messages.map(m => m.id)).toEqual([openTopicMsg.id])
    } finally {
      topics.close()
      await c.sync.close()
    }
  })

  it('denial: queued loadTopic before A9 revoke does not call listTopicMessages after A9', async () => {
    const c = topicClient()
    try {
      c.topicsApi.listTimeline.mockResolvedValueOnce(ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 2,
        has_more: false,
        items: [{ kind: 'topic', topic: { ...summary('T1', 2, 1), latest_message: channelMsg('A', 2, 'T1') } }],
      }))
      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 2 })
      await flush()

      const callsBefore = c.topicsApi.listTopicMessages.mock.calls.length
      const pending = c.topics.loadTopic('A', 'T1')
      c.sync.channelAccess.revoke('A')
      await pending
      await flush()
      expect(c.topicsApi.listTopicMessages).toHaveBeenCalledTimes(callsBefore)
    } finally {
      await c.sync.close()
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

  it('production Session with Unread issues zero Topic summary reads on quiet public switch-back and refreshes only stale Topic scopes', async () => {
    const c1Unread: UnreadChannel = {
      ...channel('c1', 'general'),
      history_generation: GEN,
      as_of_seq: 5,
      read_seq: 5,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const c2Unread: UnreadChannel = {
      ...channel('c2', 'random'),
      history_generation: GEN,
      as_of_seq: 1,
      read_seq: 1,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const listChannelsSpy = vi.spyOn(api, 'listChannels').mockResolvedValue(
      ok<ChannelList>({ history_generation: GEN, channels: [c1Unread, c2Unread] }),
    )
    const net = fakeNetwork()
    const opts = net.options('me')
    const summarySpy = vi.fn(opts.topicsApi!.getTopicSummary)
    const timelineSpy = vi.fn(opts.topicsApi!.listTimeline)
    const session = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      initialRole: 'member',
      onEnded: vi.fn(),
      ...opts,
      channelsApi: undefined,
      unreadApi: undefined,
      topicsApi: { ...opts.topicsApi!, listTimeline: timelineSpy, getTopicSummary: summarySpy },
    })
    try {
      net.timelines.c1 = ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        has_more: false,
        items: [
          { kind: 'topic', topic: { ...summary('T1', 3, 2), read_seq: 3, unread_count: 0, latest_message: channelMsg('c1', 3, 'T1') } },
          { kind: 'topic', topic: { ...summary('T2', 5, 2), read_seq: 5, unread_count: 0, latest_message: channelMsg('c1', 5, 'T2') } },
        ],
      })
      net.timelines.c2 = ok(pageFor('c2', 1, 1))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 5)
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(2)

      // Switch to c2 then quietly back to c1.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()

      summarySpy.mockClear()
      timelineSpy.mockClear()
      const listCallsBefore = listChannelsSpy.mock.calls.length

      session.channels.select('c1')
      await settle()
      expect(summarySpy).not.toHaveBeenCalled()
      expect(timelineSpy).not.toHaveBeenCalled()
      expect(listChannelsSpy).toHaveBeenCalledTimes(listCallsBefore)

      net.subscribed('c1', 5)
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(2)
      expect(summarySpy).not.toHaveBeenCalled()
      expect(timelineSpy).not.toHaveBeenCalled()
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(0)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(0)
    } finally {
      session.close()
      listChannelsSpy.mockRestore()
    }
  })

  it('leaving before confirmation keeps staleSummaries for the next confirmation', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const t1m2 = channelMsg('A', 2, 'T1')
      const t1m3 = channelMsg('A', 3, 'T1')
      const t2m5 = channelMsg('A', 5, 'T2')
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            has_more: false,
            items: [
              { kind: 'topic', topic: { ...summary('T1', 3, 2), latest_message: t1m3 } },
              { kind: 'topic', topic: { ...summary('T2', 5, 1), latest_message: t2m5 } },
            ],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockResolvedValue(ok({
        history_generation: GEN,
        as_of_seq: 6,
        topic: { ...summary('T1', 3, 2), latest_message: { ...t1m3, body: 'refreshed' } },
      }))

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()

      // Leave A -> visit B.
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      // Return to A: replay delivers an edit to older message seq=2 (version=6) in T1, advancing cursor to 6, before subscribed.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'edit',
        seq: 6,
        message: { ...t1m2, version: 6, body: 'edited older' },
      })
      await flush()
      expect(c.sync.get().channels.A.cursor).toBe(6)
      expect(c.topics.isSummaryStale('A', 'T1')).toBe(true)

      // Leave A AGAIN before confirmation arrives!
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      // Return to A and confirm at caught_up_seq=6 (first subscribed completes the superseded watch; second confirms the new watch).
      c.topicsApi.getTopicSummary.mockClear()
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()
      expect(c.sync.get().channels.A.subscription?.confirmed).toBe(true)

      // T1's dirty mark must have survived the unconfirmed leave; only T1 refreshes.
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledTimes(1)
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledWith('A', 'T1', expect.anything())
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('cross-device read while inactive refreshes only that Topic on return', async () => {
    const c1Unread: UnreadChannel = {
      ...channel('c1', 'general'),
      history_generation: GEN,
      as_of_seq: 5,
      read_seq: 2,
      unread_count: 2,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const c2Unread: UnreadChannel = {
      ...channel('c2', 'random'),
      history_generation: GEN,
      as_of_seq: 1,
      read_seq: 1,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const listChannelsSpy = vi.spyOn(api, 'listChannels').mockResolvedValue(
      ok<ChannelList>({ history_generation: GEN, channels: [c1Unread, c2Unread] }),
    )
    const net = fakeNetwork()
    const opts = net.options('me')
    const summarySpy = vi.fn(async (ch: string, topicId: string): Promise<Result<TopicSummaryResponse>> => ok({
      history_generation: GEN,
      as_of_seq: 5,
      topic: { ...summary(topicId, topicId === 'T1' ? 3 : 5, 2), read_seq: 5, unread_count: 0, latest_message: channelMsg(ch, topicId === 'T1' ? 3 : 5, topicId) },
    }))
    const session = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      initialRole: 'member',
      onEnded: vi.fn(),
      ...opts,
      channelsApi: undefined,
      unreadApi: undefined,
      topicsApi: { ...opts.topicsApi!, getTopicSummary: summarySpy },
    })
    try {
      net.timelines.c1 = ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        has_more: false,
        items: [
          { kind: 'topic', topic: { ...summary('T1', 3, 2), read_seq: 1, unread_count: 1, latest_message: channelMsg('c1', 3, 'T1') } },
          { kind: 'topic', topic: { ...summary('T2', 5, 2), read_seq: 2, unread_count: 1, latest_message: channelMsg('c1', 5, 'T2') } },
        ],
      })
      net.timelines.c2 = ok(pageFor('c2', 1, 1))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 5)
      await settle()
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(1)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(1)

      // Switch to c2 so c1 is retained inactive.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()
      summarySpy.mockClear()

      // Cross-device read marks T1 read while c1 is inactive; no fetch while inactive.
      net.event({ type: 'read_position_changed', channel_id: 'c1', topic_id: 'T1', read_seq: 3 })
      await settle()
      expect(summarySpy).not.toHaveBeenCalled()

      // Switch back to c1: only T1 refreshes; T2 stays untouched.
      session.channels.select('c1')
      await settle()
      net.subscribed('c1', 5)
      await settle()
      await settle()
      expect(summarySpy).toHaveBeenCalledWith('c1', 'T1', expect.anything())
      expect(summarySpy.mock.calls.every(([, topic]) => topic === 'T1')).toBe(true)
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(0)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(1)
    } finally {
      session.close()
      listChannelsSpy.mockRestore()
    }
  })

  it('summary refresh replaces a tombstoned latest excerpt with an older Message', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const olderSurviving = { ...channelMsg('A', 3, 'T1'), body: 'older surviving' }
      const deletedLatest = { ...channelMsg('A', 5, 'T1'), body: 'will be deleted' }
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            has_more: false,
            items: [{ kind: 'topic', topic: { ...summary('T1', 5, 2), latest_message: deletedLatest } }],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockResolvedValueOnce(ok({
        history_generation: GEN,
        as_of_seq: 6,
        topic: { ...summary('T1', 3, 1), latest_message: olderSurviving },
      }))

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()

      // Switch away then return with a tombstone for seq 5 at version 6.
      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'delete',
        seq: 6,
        message: { ...deletedLatest, version: 6, deleted: true, body: undefined, mentions: undefined },
      })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()

      const line = c.topics.get('A').lines.find(l => l.kind === 'topic' && l.topicId === 'T1')
      expect(line?.kind).toBe('topic')
      if (line?.kind === 'topic') {
        expect(line.latestMessage.id).toBe(olderSurviving.id)
        expect(line.latestMessage.deleted).toBe(false)
        expect(line.latestMessage.body).toBe('older surviving')
      }
    } finally {
      activity.close()
      await c.sync.close()
    }
  })

  it('summary refresh returning 404 topic_not_found removes the retained summary line', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const onlyMsg = { ...channelMsg('A', 3, 'T1'), body: 'last message in T1' }
      const t2Msg = { ...channelMsg('A', 5, 'T2'), body: 'surviving T2' }
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            has_more: false,
            items: [
              { kind: 'topic', topic: { ...summary('T1', 3, 1), latest_message: onlyMsg } },
              { kind: 'topic', topic: { ...summary('T2', 5, 1), latest_message: t2Msg } },
            ],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'topic_not_found' })

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()
      expect(c.topics.get('A').lines.map(l => l.kind === 'topic' ? l.topicId : '')).toEqual(['T1', 'T2'])

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'delete',
        seq: 6,
        message: { ...onlyMsg, version: 6, deleted: true, body: undefined, mentions: undefined },
      })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()

      expect(c.topics.get('A').lines.map(l => l.kind === 'topic' ? l.topicId : '')).toEqual(['T2'])
      expect(c.topics.get('A').topics.map(t => t.topicId)).toEqual(['T2'])
      expect(c.topics.get('A').topic('T1').notFound).toBe(true)
    } finally {
      activity.close()
      await c.sync.close()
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
    net.pages.dm1 = ok({ history_generation: GEN, as_of_seq: 2, has_more: false, messages: dmMsgs })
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

  it('confirmed DM renders cached Messages after reconnect', async () => {
    const net = fakeNetwork()
    const dm1 = dm('dm1', { history_generation: GEN, as_of_seq: 2, read_seq: 2, main_unread_count: 0, unread_count: 0 })
    const dmMsgs = [
      { ...record(1, 'dm1'), id: 'dm1-m1', body: 'first dm', sender: 'peer' },
      { ...record(2, 'dm1'), id: 'dm1-m2', body: 'second dm', sender: 'peer' },
    ]
    net.pages.dm1 = ok({ history_generation: GEN, as_of_seq: 2, has_more: false, messages: dmMsgs })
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

      // Open DM dm1 and confirm subscription so sync holds its Messages.
      session.channels.selectHint('dm1')
      await settle()
      net.subscribed('dm1', 2)
      await settle()
      expect(session.topics.get('dm1').lines).toHaveLength(2)

      // Switch to c1 so dm1 is inactive, then drop the connection.
      session.channels.select('c1')
      await settle()
      net.subscribed('c1', 2)
      await settle()
      net.socket.onClose(1006)
      await settle()

      // Switch back to dm1 while disconnected: withheld before reconnect confirmation.
      session.channels.selectHint('dm1')
      await settle()
      expect(session.topics.get('dm1').lines).toEqual([])

      // Reconnect and confirm dm1: the confirmed, authorized DM renders its Messages from sync.
      await vi.advanceTimersByTimeAsync(10_000)
      net.socket.onReady()
      await settle()
      expect(session.topics.get('dm1').awaitingConfirmation).toBe(true)
      expect(session.topics.get('dm1').lines).toEqual([])

      net.subscribed('dm1', 2)
      await settle()
      expect(session.topics.get('dm1').awaitingConfirmation).toBe(false)
      expect(session.topics.get('dm1').lines.length).toBeGreaterThan(0)
      expect(session.topics.get('dm1').lines.map(l => l.kind === 'message' ? l.message.id : '')).toEqual(
        session.sync.get().channels.dm1?.messages.map(m => m.id),
      )
    } finally {
      session.close()
    }
  })

  it('quiet switch-back after an unrelated Message rereads only the changed Topic', async () => {
    const c1Unread: UnreadChannel = {
      ...channel('c1', 'general'),
      history_generation: GEN,
      as_of_seq: 5,
      read_seq: 5,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    const c2Unread: UnreadChannel = {
      ...channel('c2', 'random'),
      history_generation: GEN,
      as_of_seq: 1,
      read_seq: 1,
      unread_count: 0,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    let listChannelsResult: ChannelList = { history_generation: GEN, channels: [c1Unread, c2Unread] }
    const listChannelsSpy = vi.spyOn(api, 'listChannels').mockImplementation(async () => ok(listChannelsResult))
    const net = fakeNetwork()
    const opts = net.options('me')
    const summarySpy = vi.fn(async (ch: string, topicId: string): Promise<Result<TopicSummaryResponse>> => ok({
      history_generation: GEN,
      as_of_seq: 7,
      topic: { ...summary(topicId, topicId === 'T1' ? 3 : 7, 3), read_seq: 5, unread_count: topicId === 'T2' ? 1 : 0, latest_message: channelMsg(ch, topicId === 'T1' ? 3 : 7, topicId) },
    }))
    const timelineSpy = vi.fn(opts.topicsApi!.listTimeline)
    const session = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      initialRole: 'member',
      onEnded: vi.fn(),
      ...opts,
      channelsApi: undefined,
      unreadApi: undefined,
      topicsApi: { ...opts.topicsApi!, listTimeline: timelineSpy, getTopicSummary: summarySpy },
    })
    try {
      net.timelines.c1 = ok({
        authors: { identities: [] },
        history_generation: GEN,
        as_of_seq: 5,
        has_more: false,
        items: [
          { kind: 'topic', topic: { ...summary('T1', 3, 2), read_seq: 3, unread_count: 0, latest_message: channelMsg('c1', 3, 'T1') } },
          { kind: 'topic', topic: { ...summary('T2', 5, 2), read_seq: 5, unread_count: 0, latest_message: channelMsg('c1', 5, 'T2') } },
        ],
      })
      net.timelines.c2 = ok(pageFor('c2', 1, 1))
      net.socket.onReady()
      await settle()
      net.subscribed('c1', 5)
      await settle()
      expect(session.topics.get('c1').lines).toHaveLength(2)

      // An unrelated main-timeline Message advances c1's cursor from 5 to 6 before leaving.
      net.event({ type: 'message', kind: 'create', seq: 6, message: { ...channelMsg('c1', 6, null), sender: 'other', body: 'main-only' } })
      await settle()
      expect(session.sync.get().channels.c1?.cursor).toBe(6)
      listChannelsResult = { history_generation: GEN, channels: [{ ...c1Unread, as_of_seq: 6, unread_count: 1, main_unread_count: 1 }, c2Unread] }

      // Leave c1 for c2, then quietly switch back to c1.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()

      summarySpy.mockClear()
      timelineSpy.mockClear()

      session.channels.select('c1')
      await settle()
      net.subscribed('c1', 6)
      await settle()
      await settle()

      // Zero Topic summary reads for unchanged T1 and T2 even though cursor (6) > baseline as_of_seq (5).
      expect(summarySpy).not.toHaveBeenCalled()
      expect(timelineSpy).not.toHaveBeenCalled()
      expect(session.unread.get('c1').topics.T1?.unreadCount).toBe(0)
      expect(session.unread.get('c1').topics.T2?.unreadCount).toBe(0)

      // Now leave c1 again and replay a new Message in T2 (seq 7) on return; only T2 refreshes, T1 stays at zero reads.
      session.channels.select('c2')
      await settle()
      net.subscribed('c2', 1)
      await settle()
      summarySpy.mockClear()

      session.channels.select('c1')
      await settle()
      net.event({ type: 'message', kind: 'create', seq: 7, message: { ...channelMsg('c1', 7, 'T2'), sender: 'other', body: 'new in T2' } })
      net.subscribed('c1', 7)
      await settle()
      await settle()

      expect(summarySpy).toHaveBeenCalledWith('c1', 'T2', expect.anything())
      expect(summarySpy.mock.calls.every(([, topic]) => topic === 'T2')).toBe(true)
    } finally {
      session.close()
      listChannelsSpy.mockRestore()
    }
  })

  it('stale topic_not_found older than a newer Create keeps the Topic', async () => {
    const activity = createActivity({ watched: () => true })
    const c = topicClient(activity)
    try {
      const onlyMsg = { ...channelMsg('A', 3, 'T1'), body: 'last message in T1' }
      const t2Msg = { ...channelMsg('A', 5, 'T2'), body: 'surviving T2' }
      const delayed404 = deferred<Result<TopicSummaryResponse>>()
      c.topicsApi.listTimeline.mockImplementation((async (ch = 'A') => ch === 'A'
        ? ok({
            authors: { identities: [] },
            history_generation: GEN,
            as_of_seq: 5,
            has_more: false,
            items: [
              { kind: 'topic', topic: { ...summary('T1', 3, 1), latest_message: onlyMsg } },
              { kind: 'topic', topic: { ...summary('T2', 5, 1), latest_message: t2Msg } },
            ],
          })
        : ok(pageFor(ch, 1, 1))) as typeof c.topicsApi.listTimeline)
      c.topicsApi.getTopicSummary.mockReturnValueOnce(delayed404.promise)

      await c.sync.start()
      c.handlers[0].onReady()
      await c.sync.watch('A')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 5 })
      await flush()

      await c.sync.unwatch('A')
      await c.sync.watch('B')
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
      await flush()

      // Return to A with delete of T1's last Message; summary read for T1 starts and is held.
      await c.sync.unwatch('B')
      await c.sync.watch('A')
      c.handlers[0].onEvent({
        type: 'message',
        kind: 'delete',
        seq: 6,
        message: { ...onlyMsg, version: 6, deleted: true, body: undefined, mentions: undefined },
      })
      c.handlers[0].onEvent({ history_generation: GEN, type: 'subscribed', channel_id: 'A', caught_up_seq: 6 })
      await flush()
      await flush()
      expect(c.topicsApi.getTopicSummary).toHaveBeenCalledWith('A', 'T1', expect.anything())

      // While the 404 summary response is held, a newer Create arrives in T1 at seq 7.
      const revived = { ...channelMsg('A', 7, 'T1'), body: 'revived in T1' }
      c.handlers[0].onEvent({ type: 'message', kind: 'create', seq: 7, message: revived })
      await flush()

      // Release the delayed 404 topic_not_found: T1 must stay with the newer Create.
      delayed404.resolve({ ok: false, kind: 'http', status: 404, error: 'topic_not_found' })
      await flush()
      await flush()

      const t1Line = c.topics.get('A').lines.find(l => l.kind === 'topic' && l.topicId === 'T1')
      expect(t1Line?.kind).toBe('topic')
      if (t1Line?.kind === 'topic') {
        expect(t1Line.latestMessage.id).toBe(revived.id)
        expect(t1Line.latestMessage.body).toBe('revived in T1')
      }
      expect(c.topics.get('A').topics.map(t => t.topicId)).toEqual(['T2', 'T1'])
      expect(c.topics.get('A').topic('T1').notFound).toBe(false)
    } finally {
      activity.close()
      await c.sync.close()
    }
  })
})
