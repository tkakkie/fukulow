import { flushSync, mount, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import type { Identity, Result, TimelinePage, UnreadChannel } from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { channelsAdapter } from './channels.svelte'
import { dmsAdapter } from './dms.svelte'
import { dm } from './dm-test-helpers'
import { createNavigation, type NavigationBrowser } from './navigation'
import { navigationTargetsAdapter } from './navigation-targets.svelte'
import { repliesAdapter } from './replies.svelte'
import { createSession } from './session'
import { syncAdapter } from './sync.svelte'
import { deferred } from './topic-test-helpers'
import { topicsAdapter } from './topics.svelte'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'
import { installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'

const dom = installMiniDom()
const GEN = '00000000-0000-4000-8000-000000000515'

afterEach(() => {
  vi.useRealTimers()
})

async function step() {
  await settle()
  await settle()
  flushSync()
}

function mountWorkspace(opts?: { withUnread?: boolean; intentPrefetch?: boolean; withTopic?: boolean }) {
  const net = fakeNetwork()
  const options = net.options('me')
  const timelineCalls: string[] = []
  const topicReads = vi.spyOn(options.topicsApi!, 'listTopicMessages')
  const replyReads = vi.spyOn(options.repliesApi!, 'listReplyChain')
  const rawTopicsApi = options.topicsApi!
  options.topicsApi = {
    ...rawTopicsApi,
    listTimeline(ch, query, signal) {
      timelineCalls.push(ch)
      return rawTopicsApi.listTimeline(ch, query, signal)
    },
  }
  const c1Msgs = [
    { ...record(1, 'c1'), id: 'c1-m1', body: 'first in c1', sender: 'other' },
    { ...record(2, 'c1'), id: 'c1-m2', body: 'second in c1', sender: 'other' },
  ]
  const c2Msgs = [
    { ...record(1, 'c2'), id: 'c2-m1', body: 'first in c2', sender: 'other' },
  ]
  net.timelines.c1 = ok({
    history_generation: GEN,
    as_of_seq: 2,
    has_more: false,
    items: c1Msgs.map(message => ({ kind: 'message' as const, message })),
  })
  net.timelines.c2 = ok({
    history_generation: GEN,
    as_of_seq: 1,
    has_more: false,
    items: c2Msgs.map(message => ({ kind: 'message' as const, message })),
  })
  if (opts?.intentPrefetch && opts.withTopic !== false) {
    const topicMessage = { ...c1Msgs[0], topic_id: 'T' }
    net.pages.c1 = ok({
      history_generation: GEN, as_of_seq: 2, has_more: false,
      messages: [topicMessage, c1Msgs[1]],
    })
    net.timelines.c1 = ok({
      history_generation: GEN, as_of_seq: 2, has_more: false,
      items: [{ kind: 'topic', topic: {
        id: 'T', name: 'Topic', first_seq: 1, last_seq: 1, message_count: 1,
        latest_message: topicMessage, read_seq: 1, unread_count: 0, mention_unread_count: 0,
      } }, { kind: 'message', message: c1Msgs[1] }],
    })
  }
  const c1Unread: UnreadChannel = {
    ...channel('c1', 'general'),
    history_generation: GEN,
    as_of_seq: 2,
    read_seq: 2,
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
  net.unreadChannels.c1 = c1Unread
  net.unreadChannels.c2 = c2Unread
  net.unreadListResult = ok({ history_generation: GEN, channels: [c1Unread, c2Unread] })

  const dm1 = dm('dm1', { history_generation: GEN, as_of_seq: 2, read_seq: 2, main_unread_count: 0, unread_count: 0 })
  const dmMsgs = [
    { ...record(1, 'dm1'), id: 'dm1-m1', body: 'first dm secret', sender: 'peer' },
    { ...record(2, 'dm1'), id: 'dm1-m2', body: 'second dm secret', sender: 'peer' },
  ]
  net.pages.dm1 = ok({ history_generation: GEN, as_of_seq: 2, has_more: false, messages: dmMsgs })
  const dmRows = [dm1]
  const rawSession = createSession({
    selfId: 'me',
    initialRole: 'admin',
    onEnded: vi.fn(),
    organizationId: opts?.intentPrefetch ? 'org-1' : undefined,
    ...options,
    dmsApi: {
      changes: async ({ lane }) => ok({ dms: dmRows.map(({ id, kind, peer }) => ({ id, kind, peer })), next_cursor: lane, caught_up: true }),
      list: async (q) => ok({ history_generation: GEN, dms: q.channel_id ? dmRows.filter(row => q.channel_id!.includes(row.id)) : dmRows, next_cursor: null }),
      open: async () => ok(dm1),
    },
  })
  const sync = syncAdapter(rawSession.sync)
  const channels = channelsAdapter(rawSession.channels)
  const dms = rawSession.dms ? dmsAdapter(rawSession.dms) : undefined
  const topicsCache = new Map<string, ReturnType<typeof topicsAdapter>>()
  const repliesCache = new Map<string, ReturnType<typeof repliesAdapter>>()
  const unreadCache = new Map<string, ReturnType<typeof unreadAdapter>>()
  const sessionModel = {
    ...(opts?.intentPrefetch ? {
      prefetchIntent: rawSession.prefetchIntent,
      navigateIntent: rawSession.navigateIntent,
      discardIntent: rawSession.discardIntent,
    } : {}),
    sync,
    channels,
    dms,
    topics(id: string) {
      let a = topicsCache.get(id)
      if (!a) topicsCache.set(id, a = topicsAdapter(rawSession.topics, id))
      return a
    },
    replies(id: string) {
      let a = repliesCache.get(id)
      if (!a) repliesCache.set(id, a = repliesAdapter(rawSession.replies, id, opts?.intentPrefetch ? rawSession.replyCounts : undefined))
      return a
    },
    unread: opts?.withUnread === false ? undefined : (id: string) => {
      let a = unreadCache.get(id)
      if (!a) unreadCache.set(id, a = unreadAdapter(rawSession.unread, id))
      return a
    },
    navigationTargets: navigationTargetsAdapter(rawSession.navigationTargets),
    channelMembers: rawSession.channelMembers,
    onChannelRevoked: rawSession.onChannelRevoked,
    close: () => rawSession.close(),
  }

  let href = '/o/org-1/c/c1'
  let historyState: unknown = null
  const browser: NavigationBrowser = {
    location: { get href() { return href } } as Location,
    history: {
      get state() { return historyState },
      pushState(state: unknown, _: string, url?: string | URL | null) { historyState = state; href = String(url) },
      replaceState(state: unknown, _: string, url?: string | URL | null) { historyState = state; href = String(url) },
    } as History,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  const navigation = createNavigation(browser)
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const instance = mount(Workspace, {
    target: host as unknown as Element,
    props: {
      session: sessionModel,
      navigation,
      organization: {
        organization: {
          organization_id: 'org-1',
          name: 'Org 1',
          capabilities: {
            can_create_channels: { allowed: true },
            can_invite: { allowed: true },
            can_deactivate_members: { allowed: true },
            can_manage_roles: { allowed: true },
          },
        },
        member: { id: 'me', name: '自分', role: 'admin' },
      },
      selectedOrganizationId: 'org-1',
    },
  })

  return {
    net,
    rawSession,
    navigation,
    host,
    timelineCalls,
    topicReads,
    replyReads,
    async init() {
      net.lists[0].resolve(ok({ history_generation: GEN, channels: [c1Unread, c2Unread] }))
      net.socket.onReady()
      await step()
      net.subscribed('c1', 2)
      await step()
    },
    async establishFreshAccess() {
      const identity: Identity = {
        organization: {
          organization_id: 'org-1',
          name: 'Org 1',
          capabilities: {
            can_create_channels: { allowed: true },
            can_invite: { allowed: true },
            can_deactivate_members: { allowed: true },
            can_manage_roles: { allowed: true },
          },
        },
        member: { id: 'me', name: '自分', role: 'admin' },
      }
      const meSpy = vi.spyOn(api, 'getOrganizationMe').mockResolvedValueOnce(ok(identity))
      try {
        const listsBefore = net.lists.length
        net.event({ type: 'members_changed' })
        net.event({ type: 'channel_list_changed' })
        await vi.advanceTimersByTimeAsync(250)
        await step()
        if (net.lists.length > listsBefore) {
          net.lists.at(-1)!.resolve(ok({ history_generation: GEN, channels: [c1Unread, c2Unread] }))
        }
        await step()
      } finally {
        meSpy.mockRestore()
      }
    },
    cleanup() {
      unmount(instance)
      rawSession.close()
      host.remove()
    },
  }
}

it('waits for pointer-down on a Channel row and shows its prefetched rows only after subscribed', async () => {
  vi.useFakeTimers()
  const w = mountWorkspace({ intentPrefetch: true })
  try {
    await w.init()
    const row = w.host.querySelector('[data-channel-id="c2"] button.ui-list-row')!
    row.dispatchEvent(new MiniDomEvent('pointerenter'))
    row.dispatchEvent(new MiniDomEvent('pointermove', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(500)
    expect(w.timelineCalls.filter(id => id === 'c2')).toHaveLength(0)

    row.dispatchEvent(Object.assign(new MiniDomEvent('pointerdown', { bubbles: true }), { button: 0, isPrimary: true }))
    await step()
    expect(w.timelineCalls.filter(id => id === 'c2')).toHaveLength(1)
    expect(w.net.subscribeCount('c2')).toBe(0)
    row.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    await step()
    expect(w.host.querySelector('#main-content [data-message-id="c2-m1"]')).toBeNull()
    w.net.subscribed('c2', 1)
    await step()
    expect(w.host.querySelector('#main-content [data-message-id="c2-m1"]')).not.toBeNull()
    expect(w.timelineCalls.filter(id => id === 'c2')).toHaveLength(1)
  } finally { w.cleanup() }
})

it('does not prefetch Reply chains while arrowing through rows without Replies', async () => {
  vi.useFakeTimers()
  const w = mountWorkspace({ intentPrefetch: true, withTopic: false })
  try {
    await w.init()
    expect(w.rawSession.replyCounts.get('c1')).toMatchObject({ 'c1-m1': 0, 'c1-m2': 0 })
    const first = w.host.querySelector('[data-message-id="c1-m1"] article')!
    const second = w.host.querySelector('[data-message-id="c1-m2"] article')!
    for (const row of [first, second]) {
      const matches = row.matches.bind(row)
      vi.spyOn(row, 'matches').mockImplementation(selector => selector === ':focus-visible' || matches(selector))
    }
    first.focus()
    first.dispatchEvent(new MiniDomEvent('focus'))
    await vi.advanceTimersByTimeAsync(150)
    first.dispatchEvent(Object.assign(new MiniDomEvent('keydown', { bubbles: true, cancelable: true }), { key: 'ArrowDown' }))
    await step()
    expect(dom.doc.activeElement).toBe(second)
    first.dispatchEvent(new MiniDomEvent('blur'))
    second.dispatchEvent(new MiniDomEvent('focus'))
    await vi.advanceTimersByTimeAsync(150)
    expect(w.replyReads).not.toHaveBeenCalled()
  } finally { w.cleanup() }
})

it('cancels a focused Reply opener’s prefetch when the pointer leaves it', async () => {
  vi.useFakeTimers()
  const w = mountWorkspace({ intentPrefetch: true })
  try {
    await w.init()
    w.replyReads.mockImplementationOnce(() => new Promise(() => {}))
    const opener = w.host.querySelector('[data-message-id="c1-m2"] .ui-message-row__footer button')!
    const matches = opener.matches.bind(opener)
    vi.spyOn(opener, 'matches').mockImplementation(selector => selector === ':focus-visible' || matches(selector))
    opener.dispatchEvent(new MiniDomEvent('focus'))
    await vi.advanceTimersByTimeAsync(120)
    expect(w.replyReads).toHaveBeenCalledOnce()
    const signal = w.replyReads.mock.calls[0][3]!
    opener.dispatchEvent(Object.assign(new MiniDomEvent('pointerdown', { bubbles: true }), { button: 0, isPrimary: true }))
    await step()
    expect(signal.aborted).toBe(false)
    opener.dispatchEvent(new MiniDomEvent('pointerleave'))
    expect(signal.aborted).toBe(true)
    expect(w.replyReads).toHaveBeenCalledOnce()
  } finally { w.cleanup() }
})

it.each([
  { control: 'Topic row', selector: '[data-channel-id="c1"] .ui-list-row-group--topic button.ui-list-row', cancel: 'pointerleave' },
  { control: 'Reply opener', selector: '[data-message-id="c1-m2"] .ui-message-row__footer button', cancel: 'pointercancel' },
] as const)('$control ignores hover, starts prefetch on pointer-down and aborts on $cancel', async ({ control, selector, cancel }) => {
  vi.useFakeTimers()
  const w = mountWorkspace({ intentPrefetch: true })
  try {
    await w.init()
    const topic = control === 'Topic row'
    const read = topic ? w.topicReads : w.replyReads
    read.mockImplementationOnce(() => new Promise(() => {}))
    const opener = w.host.querySelector(selector)!
    expect(opener).not.toBeNull()
    opener.dispatchEvent(new MiniDomEvent('pointerenter'))
    opener.dispatchEvent(new MiniDomEvent('pointermove', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(500)
    expect(read).not.toHaveBeenCalled()

    opener.dispatchEvent(Object.assign(new MiniDomEvent('pointerdown', { bubbles: true }), { button: 0, isPrimary: true }))
    await step()
    expect(read).toHaveBeenCalledExactlyOnceWith('c1', topic ? 'T' : 'c1-m2',
      { history_generation: GEN, ...(topic ? {} : { after_seq: 0 }) }, expect.any(AbortSignal))
    const signal = read.mock.calls[0][3]!
    expect(signal.aborted).toBe(false)
    opener.dispatchEvent(new MiniDomEvent(cancel))
    expect(signal.aborted).toBe(true)
  } finally { w.cleanup() }
})

it('reads a fresh Channel page when replay overtakes the prefetched watermark before subscribed', async () => {
  vi.useFakeTimers()
  const w = mountWorkspace({ intentPrefetch: true })
  try {
    await w.init()
    const row = w.host.querySelector('[data-channel-id="c2"] button.ui-list-row')!
    row.dispatchEvent(Object.assign(new MiniDomEvent('pointerdown', { bubbles: true }), { button: 0, isPrimary: true }))
    await step()
    row.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    await step()
    expect(w.net.socket.sent).toContainEqual({ type: 'subscribe', channel_id: 'c2', after_seq: 1, history_generation: GEN })
    expect(w.rawSession.topics.get('c2')).toMatchObject({ lines: [], awaitingConfirmation: true })

    const edited = { ...record(1, 'c2'), id: 'c2-m1', version: 2, body: 'edited during replay' }
    const fresh = { ...record(3, 'c2'), id: 'fresh-history', body: 'fresh Channel page' }
    w.net.timelines.c2 = ok({
      history_generation: GEN, as_of_seq: 3, has_more: false,
      items: [edited, fresh].map(message => ({ kind: 'message' as const, message })),
    })
    w.net.event({ type: 'message', kind: 'edit', seq: 2, message: edited })
    await step()
    expect(w.rawSession.sync.get().channels.c2).toMatchObject({ mutationSeq: 2, subscription: { confirmed: false } })
    expect(w.host.querySelector('#main-content [data-message-id="c2-m1"]')).toBeNull()
    expect(w.timelineCalls.filter(id => id === 'c2')).toHaveLength(1)

    w.net.subscribed('c2', 2)
    await step()
    expect(w.timelineCalls.filter(id => id === 'c2')).toHaveLength(2)
    expect(w.rawSession.topics.get('c2').lines).toMatchObject([
      { kind: 'message', message: edited }, { kind: 'message', message: fresh },
    ])
    expect(w.host.querySelector('#main-content [data-message-id="fresh-history"]')).not.toBeNull()
  } finally { w.cleanup() }
})

describe('retained windows UI (#1183)', () => {
  it('shows retained rows immediately before subscription confirmation on warm switch-back for a known-ordinary Channel without listTimeline refetch, then reconciles replay', async () => {
    vi.useFakeTimers()
    const w = mountWorkspace()
    try {
      await w.init()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).not.toBeNull()
      expect(w.timelineCalls.filter(c => c === 'c1')).toHaveLength(1)

      // Switch to c2.
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c2' })
      await step()
      w.net.subscribed('c2', 1)
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="c2-m1"]')).not.toBeNull()

      // Establish fresh non-Guest Role and public Channel list after leaving c1.
      await w.establishFreshAccess()

      // Switch back to c1 (known-ordinary public with current access established): retained rows render immediately before subscribed with no Skeleton and no listTimeline refetch.
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c1' })
      await step()
      expect(w.rawSession.sync.get().channels.c1.subscription?.confirmed).toBe(false)
      expect(w.timelineCalls.filter(c => c === 'c1')).toHaveLength(1)
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [aria-label="メッセージを読み込み中"]')).toBeNull()

      // Server replays seq 3 and confirms subscription; retained + replayed rows render with no Skeleton and no second listTimeline.
      const m3 = { ...record(3, 'c1'), id: 'c1-m3', body: 'replayed in c1', sender: 'other' }
      w.net.event({ type: 'message', kind: 'create', seq: 3, message: m3 })
      w.net.subscribed('c1', 3)
      await step()
      expect(w.timelineCalls.filter(c => c === 'c1')).toHaveLength(1)
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m3"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [aria-label="メッセージを読み込み中"]')).toBeNull()
    } finally {
      w.cleanup()
    }
  })

  it.each([true, false])('unconfirmed main reloads through listTimeline (subscribed first: %s)', async subscribedFirst => {
    vi.useFakeTimers()
    const me = deferred<Result<Identity>>()
    const meSpy = vi.spyOn(api, 'getOrganizationMe').mockReturnValue(me.promise)
    const w = mountWorkspace()
    try {
      await w.init()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).not.toBeNull()
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c2' })
      await step()
      w.net.subscribed('c2', 1)
      await step()

      const listsBefore = w.net.lists.length
      w.net.event({ type: 'members_changed' })
      w.net.event({ type: 'channel_list_changed' })
      await vi.advanceTimersByTimeAsync(250)
      await step()
      expect(meSpy).toHaveBeenCalled()
      expect(w.net.lists.length).toBeGreaterThan(listsBefore)

      const timeline = deferred<Result<TimelinePage>>()
      w.net.timelines.c1 = timeline.promise as unknown as Result<TimelinePage>
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c1' })
      await step()
      expect(w.rawSession.sync.get().channels.c1.subscription?.confirmed).toBe(false)
      expect(w.timelineCalls.filter(c => c === 'c1')).toHaveLength(2)
      expect(w.host.querySelector('#main-content [aria-label="メッセージを読み込み中"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id^="c1-"]')).toBeNull()

      if (subscribedFirst) {
        w.net.subscribed('c1', 2)
        await step()
        expect(w.rawSession.sync.get().channels.c1.subscription?.confirmed).toBe(true)
        expect(w.host.querySelector('#main-content [data-message-id^="c1-"]')).toBeNull()
      }

      const message = { ...record(2, 'c1'), id: 'c1-m2', version: 3, body: 'fresh from listTimeline', sender: 'other' }
      timeline.resolve(ok({ history_generation: GEN, as_of_seq: 3, has_more: false, items: [{ kind: 'message', message }] }))
      await step()
      expect(w.rawSession.sync.get().channels.c1.subscription?.confirmed).toBe(subscribedFirst)
      expect(w.timelineCalls.filter(c => c === 'c1')).toHaveLength(2)
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')?.textContent).toContain(message.body)
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [aria-label="メッセージを読み込み中"]')).toBeNull()
    } finally {
      w.cleanup()
      meSpy.mockRestore()
    }
  })

  it('drops retained rows at once when revoke notice is absent and warm-return subscription is refused (C9)', async () => {
    vi.useFakeTimers()
    const w = mountWorkspace()
    try {
      await w.init()
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c2' })
      await step()
      w.net.subscribed('c2', 1)
      await step()

      // Fresh access was established while on c2, then server revokes c1 without a notice.
      await w.establishFreshAccess()

      // Switch back to c1 (still known-ordinary public): retained rows show while confirmation is pending.
      w.net.timelines.c1 = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c1' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).not.toBeNull()

      // Server refuses the new subscription (C9): retained window is purged and rows are dropped at once.
      w.net.event({ type: 'error', channel_id: 'c1', code: 'channel_not_found' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).toBeNull()
      expect(w.rawSession.topics.get('c1').lines).toEqual([])
      expect(w.rawSession.topics.get('c1').main.asOfSeq).toBeUndefined()
      expect(w.host.textContent).toContain('このチャンネルは利用できません')
    } finally {
      w.cleanup()
    }
  })

  it('removes retained rows from display when C10 arrives immediately after warm return', async () => {
    vi.useFakeTimers()
    const w = mountWorkspace()
    try {
      await w.init()
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c2' })
      await step()
      w.net.subscribed('c2', 1)
      await step()
      await w.establishFreshAccess()

      // Warm return to c1, then C10 (4003) arrives before subscription confirmation.
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c1' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).not.toBeNull()

      w.net.socket.onClose(4003)
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).toBeNull()
      expect(w.rawSession.topics.get('c1').lines).toEqual([])
      expect(w.rawSession.topics.get('c1').main.asOfSeq).toBeUndefined()
      expect(w.host.textContent).toContain('この組織は利用できません')
    } finally {
      w.cleanup()
    }
  })

  it('shows no retained rows on return after access revoked while away or while connection is down', async () => {
    vi.useFakeTimers()
    const w = mountWorkspace()
    try {
      await w.init()
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c2' })
      await step()
      w.net.subscribed('c2', 1)
      await step()
      await w.establishFreshAccess()

      // Access revoked while away on c2.
      w.net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
      await step()

      // Hold the fresh listTimeline response to verify no retained rows flash before server denies.
      let resolveDenied!: (value: Result<TimelinePage>) => void
      w.net.timelines.c1 = new Promise<Result<TimelinePage>>(r => { resolveDenied = r }) as unknown as Result<TimelinePage>
      w.rawSession.channels.selectHint('c1')
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c1' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).toBeNull()

      resolveDenied({ ok: false, kind: 'http', status: 404, error: 'channel_not_found' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).toBeNull()
      expect(w.host.textContent).toContain('このチャンネルは利用できません')
    } finally {
      w.cleanup()
    }
  })

  it('shows no retained rows when switching back while the connection is down', async () => {
    const w = mountWorkspace()
    try {
      await w.init()
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c2' })
      await step()
      w.net.subscribed('c2', 1)
      await step()

      // Connection drops while c1 is inactive; switching back to c1 must not show retained rows.
      w.net.socket.onClose(1006)
      await step()
      w.net.timelines.c1 = new Promise<Result<TimelinePage>>(() => {}) as unknown as Result<TimelinePage>
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c1' })
      await step()
      await step()
      expect(w.rawSession.topics.get('c1').main.loading).toBe(true)
      expect(w.host.querySelector('#main-content [data-message-id="c1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="c1-m2"]')).toBeNull()
      expect(w.host.querySelector('#main-content [aria-label="メッセージを読み込み中"]')).not.toBeNull()
    } finally {
      w.cleanup()
    }
  })

  it('denial: DM warm return withholds cached Messages before subscribed and never displays them when denied', async () => {
    vi.useFakeTimers()
    const w = mountWorkspace({ withUnread: false })
    try {
      await w.init()
      w.net.event({ type: 'activity_ready' })
      await vi.advanceTimersByTimeAsync(1_000)
      await step()
      expect(w.rawSession.dms?.get().rows.map(r => r.identity.id)).toEqual(['dm1'])

      // Open DM dm1 and confirm subscription so its Messages are cached in sync.
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'dm1' })
      await step()
      w.net.subscribed('dm1', 2)
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m1"]')).not.toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m2"]')).not.toBeNull()

      // Switch away to c1 so dm1 becomes an inactive cached DM.
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c1' })
      await step()
      w.net.subscribed('c1', 2)
      await step()

      // Warm return to dm1 (no revoke notice): cached DM rows must NOT appear before subscribed!
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'dm1' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m2"]')).toBeNull()
      expect(w.host.querySelector('#main-content [aria-label="メッセージを読み込み中"]')).not.toBeNull()

      // Server refuses dm1 subscription (C9): cached DM rows never appear through reconnect or denial.
      w.net.pages.dm1 = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
      w.net.event({ type: 'error', channel_id: 'dm1', code: 'channel_not_found' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m2"]')).toBeNull()
      await vi.advanceTimersByTimeAsync(1_000)
      w.net.socket.onReady()
      await step()
      w.net.event({ type: 'error', channel_id: 'dm1', code: 'channel_not_found' })
      await step()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m1"]')).toBeNull()
      expect(w.host.querySelector('#main-content [data-message-id="dm1-m2"]')).toBeNull()
      expect(w.host.textContent).toContain('このチャンネルは利用できません')
    } finally {
      w.cleanup()
    }
  })
})
