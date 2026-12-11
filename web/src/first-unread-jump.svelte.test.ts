import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import type { Message } from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { createSession } from './session'
import { createSync } from './sync'
import { createUnread } from './unread'
import { syncAdapter } from './sync.svelte'
import { buttonsByText, installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'
import { topicsAdapter } from './topics.svelte'
import { unreadAdapter } from './unread.svelte'
import CommandPalette from './CommandPalette.svelte'
import ReplyPanel from './ReplyPanel.svelte'
import ShortcutListDialog from './ShortcutListDialog.svelte'
import Timeline from './Timeline.svelte'
import TimelineFrame from './TimelineFrame.svelte'
import TopicView from './TopicView.svelte'
import { buildPaletteItems } from './command-palette'
import { repliesAdapter } from './replies.svelte'

const dom = installMiniDom()

function textSnippet(tag: string, text: string) {
  return createRawSnippet(() => ({
    render: () => `<${tag}>${text}</${tag}>`,
  }))
}

function setRowGeometry(
  scroll: { getBoundingClientRect: () => DOMRect; querySelectorAll: (sel: string) => Iterable<unknown>; scrollTop: number; scrollHeight: number; clientHeight: number },
  totalRows: number,
  rowHeight = 60,
  viewportHeight = 200,
) {
  scroll.clientHeight = viewportHeight
  scroll.getBoundingClientRect = () =>
    ({ top: 0, bottom: viewportHeight, left: 0, right: 320, width: 320, height: viewportHeight } as DOMRect)
  const items = Array.from(scroll.querySelectorAll('[data-message-id]')) as Array<{
    getAttribute: (name: string) => string | null
    getBoundingClientRect: () => DOMRect
    querySelector: (sel: string) => { getBoundingClientRect: () => DOMRect } | null
  }>
  scroll.scrollHeight = Math.max(viewportHeight, totalRows * rowHeight)
  items.forEach((item, fallbackIndex) => {
    const pos = Number(item.getAttribute('aria-posinset'))
    const index = Number.isInteger(pos) && pos > 0 ? pos - 1 : fallbackIndex
    const getRect = () => {
      const top = index * rowHeight - scroll.scrollTop
      return { top, bottom: top + rowHeight, left: 0, right: 320, width: 320, height: rowHeight } as DOMRect
    }
    item.getBoundingClientRect = getRect
    const marker = item.querySelector('[data-read-marker="true"]')
    if (marker) {
      marker.getBoundingClientRect = () => {
        const top = index * rowHeight - scroll.scrollTop
        return { top, bottom: top + 20, left: 0, right: 320, width: 320, height: 20 } as DOMRect
      }
    }
    const row = item.querySelector('.ui-message-row')
    if (row) {
      row.getBoundingClientRect = () => {
        const top = index * rowHeight - scroll.scrollTop + (marker ? 20 : 0)
        return { top, bottom: index * rowHeight - scroll.scrollTop + rowHeight, left: 0, right: 320, width: 320, height: rowHeight - (marker ? 20 : 0) } as DOMRect
      }
    }
  })
}

async function flushFrames(count = 5) {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) =>
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => resolve()) : setTimeout(resolve, 20),
    )
    await tick()
  }
}

describe('TimelineFrame, ShortcutListDialog and CommandPalette for 最初の未読へ (#1586)', () => {
  it('renders 最初の未読へ ↑ / ↓ in main variant, coexists with 新着 n件 ↓, has no live role, and never renders in panel variant', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const onjumpfirstunread = vi.fn()
    const onjumptobottom = vi.fn()

    const inst1 = mount(TimelineFrame, {
      target: host as unknown as Element,
      props: {
        variant: 'main',
        ariaLabel: 'タイムライン',
        classes: {
          root: 'timeline-section',
          scroll: 'timeline-scroll',
          firstUnread: 'timeline-first-unread',
          newBelow: 'timeline-new-below',
        },
        pinned: false,
        newerCount: 3,
        onjumptobottom,
        firstUnreadDirection: 'up',
        onjumpfirstunread,
        onconfirmreplace: () => {},
        oncancelreplace: () => {},
        composer: textSnippet('div', 'composer'),
      },
    })
    flushSync()
    const upButtons = buttonsByText(host, '最初の未読へ ↑')
    expect(upButtons).toHaveLength(1)
    expect(buttonsByText(host, '新着 3件 ↓')).toHaveLength(1)
    expect(host.querySelector('.timeline-first-unread')).not.toBeNull()
    expect(host.querySelector('.timeline-new-below')).not.toBeNull()
    // Never announced in a live region (§6)
    expect(upButtons[0].getAttribute('role')).toBeNull()
    expect(upButtons[0].getAttribute('aria-live')).toBeNull()
    expect(host.querySelector('.timeline-first-unread')?.getAttribute('role')).toBeNull()
    expect(host.querySelector('.timeline-first-unread')?.getAttribute('aria-live')).toBeNull()
    upButtons[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    expect(onjumpfirstunread).toHaveBeenCalledTimes(1)
    await unmount(inst1)

    // Down direction
    const inst2 = mount(TimelineFrame, {
      target: host as unknown as Element,
      props: {
        variant: 'main',
        classes: { root: 'topic-view', scroll: 'topic-view__scroll', firstUnread: 'topic-view__first-unread' },
        firstUnreadDirection: 'down',
        onjumpfirstunread,
        onconfirmreplace: () => {},
        oncancelreplace: () => {},
        composer: textSnippet('div', 'composer'),
      },
    })
    flushSync()
    expect(buttonsByText(host, '最初の未読へ ↓')).toHaveLength(1)
    await unmount(inst2)

    // Panel variant (ReplyPanel): never rendered even if prop were passed
    const inst3 = mount(TimelineFrame, {
      target: host as unknown as Element,
      props: {
        variant: 'panel',
        rootTag: 'div',
        classes: { root: 'reply-panel', header: 'reply-panel__header', scroll: 'reply-panel__scroll' },
        firstUnreadDirection: 'up',
        onjumpfirstunread,
        onconfirmreplace: () => {},
        oncancelreplace: () => {},
        composer: textSnippet('div', 'composer'),
      },
    })
    flushSync()
    expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(0)
    expect(buttonsByText(host, '最初の未読へ ↓')).toHaveLength(0)
    await unmount(inst3)
  })

  it('lists 最初の未読へ移動 in ⌘/ (ShortcutListDialog) as palette-only with no dedicated shortcut key', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instMac = mount(ShortcutListDialog, {
      target: host as unknown as Element,
      props: { open: true, platform: 'mac' },
    })
    flushSync()
    expect(host.textContent).toContain('最初の未読へ移動')
    expect(host.textContent).toContain('コマンドパレット（⌘K）')
    await unmount(instMac)

    const instOther = mount(ShortcutListDialog, {
      target: host as unknown as Element,
      props: { open: true, platform: 'other' },
    })
    flushSync()
    expect(host.textContent).toContain('最初の未読へ移動')
    expect(host.textContent).toContain('コマンドパレット（Ctrl+K）')
    await unmount(instOther)
  })

  it('selects 最初の未読へ移動 from CommandPalette when available', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const onselect = vi.fn()
    const items = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
        jumpFirstUnread: true,
      },
      platform: 'mac',
    })
    const inst = mount(CommandPalette, {
      target: host as unknown as Element,
      props: { open: true, items, platform: 'mac', onselect },
    })
    flushSync()
    const options = Array.from(host.querySelectorAll('[role="option"]'))
    const jumpOpt = options.find((el) => el.textContent.includes('最初の未読へ移動'))
    expect(jumpOpt).toBeDefined()
    jumpOpt!.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    expect(onselect).toHaveBeenCalledWith({ kind: 'jump-first-unread' })
    await unmount(inst)
  })
})

describe('Timeline, TopicView and ReplyPanel first-unread jump behaviour (#1586)', () => {
  async function mountMainTimeline(opts: {
    messages: Message[]
    readSeq: number
    unreadCount: number
    hasMore?: boolean
    unreadFail?: boolean
    onLoadOlder?: () => Promise<void>
  }) {
    const net = fakeNetwork()
    const history_generation = opts.messages[0].history_generation
    const maxSeq = opts.messages.at(-1)!.created_seq
    net.pages.c1 = ok({
      history_generation,
      as_of_seq: maxSeq,
      observed_seq: maxSeq,
      messages: opts.messages,
      has_more: opts.hasMore ?? false,
    })
    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation,
      as_of_seq: maxSeq,
      observed_seq: maxSeq,
      has_more: opts.hasMore ?? false,
      items: opts.messages.map((message) => ({ kind: 'message' as const, message })),
    })
    if (opts.unreadFail) {
      net.unreadListResult = { ok: false, kind: 'http', status: 500, error: 'internal_error' }
    } else {
      net.unreadChannels.c1 = {
        ...channel('c1', 'general'),
        history_generation,
        as_of_seq: maxSeq,
        read_seq: opts.readSeq,
        unread_count: opts.unreadCount,
        main_unread_count: opts.unreadCount,
        mention_unread_count: 0,
        main_mention_unread_count: 0,
      }
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options('me') })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', maxSeq)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    let available = false
    const instance = mount(Timeline, {
      target: host as unknown as Element,
      props: {
        channel: ch,
        topics,
        unread,
        channelId: 'c1',
        selfId: 'me',
        onfirstunreadavailablechange: (v: boolean) => { available = v },
      },
    })
    await settle()
    const scroll = host.querySelector('.timeline-scroll')!
    setRowGeometry(scroll as never, opts.messages.length)
    scroll.dispatchEvent(new MiniDomEvent('scroll'))
    await flushFrames()

    return {
      net,
      session,
      host,
      scroll,
      instance,
      getAvailable: () => available,
      cleanup: async () => {
        await unmount(instance)
        session.close()
      },
    }
  }

  it('shows ↑ when marker is above, ↓ when below, hides when in view, and jumps with focus without changing read position', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `msg ${i + 1}`,
    }))
    const ctx = await mountMainTimeline({ messages, readSeq: 4, unreadCount: 6 })
    try {
      // Positioned at first unread (id5, index 4 * 60 = 240): marker is in view -> button hidden
      ctx.scroll.scrollTop = 240
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(ctx.host.querySelector('[data-read-marker="true"]')).not.toBeNull()
      expect(buttonsByText(ctx.host, '最初の未読へ ↑')).toHaveLength(0)
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(0)
      expect(ctx.getAvailable()).toBe(false)

      // Scroll down past id5 (index 4 * 60 = 240; bottom = 300) -> marker is above -> 最初の未読へ ↑
      ctx.scroll.scrollTop = 400
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      await settle()
      expect(buttonsByText(ctx.host, '最初の未読へ ↑')).toHaveLength(1)
      expect(ctx.getAvailable()).toBe(true)

      // Scroll up above id5 (viewport 0..200, id5 at 240..300) -> marker is below -> 最初の未読へ ↓
      ctx.scroll.scrollTop = 0
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      await settle()
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(1)
      expect(buttonsByText(ctx.host, '最初の未読へ ↑')).toHaveLength(0)

      // Activate 最初の未読へ ↓ -> reveals id5 at top, focuses id5 row, hides button, and makes no read-position PUT
      const readSeqBefore = ctx.session.unread.get('c1').main.position
      const unreadCountBefore = ctx.session.unread.get('c1').main.unreadCount
      const markReadsBefore = ctx.net.markReads.length
      buttonsByText(ctx.host, '最初の未読へ ↓')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await flushFrames(5)
      await settle()
      expect(ctx.scroll.scrollTop).toBe(240)
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(0)
      expect(buttonsByText(ctx.host, '最初の未読へ ↑')).toHaveLength(0)
      expect(ctx.getAvailable()).toBe(false)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id5')
      expect(ctx.session.unread.get('c1').main.position).toBe(readSeqBefore)
      expect(ctx.session.unread.get('c1').main.unreadCount).toBe(unreadCountBefore)
      expect(ctx.net.markReads.length).toBe(markReadsBefore)

      // Scroll back to top and receive live message while unpinned -> coexists with 新着 1件 ↓
      ctx.scroll.scrollTop = 0
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      const liveMsg = { ...record(11, 'c1'), sender: 'other', body: 'live 11' }
      ctx.net.event({ type: 'message', seq: 11, kind: 'create', message: liveMsg })
      flushSync()
      setRowGeometry(ctx.scroll as never, 11)
      await settle()
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(1)
      expect(buttonsByText(ctx.host, '新着 1件 ↓')).toHaveLength(1)
    } finally {
      await ctx.cleanup()
    }
  })

  it('never shows the button when there is no marker (all read) or after failed-boundary fallback', async () => {
    const messages = Array.from({ length: 8 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `msg ${i + 1}`,
    }))
    // 1. All read -> no marker
    const ctxRead = await mountMainTimeline({ messages, readSeq: 8, unreadCount: 0 })
    try {
      ctxRead.scroll.scrollTop = 0
      ctxRead.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(ctxRead.host, '最初の未読へ ↑')).toHaveLength(0)
      expect(buttonsByText(ctxRead.host, '最初の未読へ ↓')).toHaveLength(0)
    } finally {
      await ctxRead.cleanup()
    }

    // 2. Failed boundary fallback -> no marker
    const ctxFail = await mountMainTimeline({ messages, readSeq: 0, unreadCount: 8, unreadFail: true })
    try {
      ctxFail.scroll.scrollTop = 0
      ctxFail.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(ctxFail.host, '最初の未読へ ↑')).toHaveLength(0)
      expect(buttonsByText(ctxFail.host, '最初の未読へ ↓')).toHaveLength(0)
    } finally {
      await ctxFail.cleanup()
    }
  })

  it('falls through when target is deleted, and hides control when no remaining unread rows exist', async () => {
    const messages = Array.from({ length: 8 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `msg ${i + 1}`,
    }))
    const ctx = await mountMainTimeline({ messages, readSeq: 6, unreadCount: 2 })
    try {
      // Original first unread is m7 (index 6); scroll up so m7 is below viewport
      ctx.scroll.scrollTop = 0
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(1)

      // Delete m7 -> target falls through to m8
      ctx.net.event({
        type: 'message',
        seq: 9,
        kind: 'delete',
        message: { ...messages[6], deleted: true, version: 9 },
      })
      await settle()
      setRowGeometry(ctx.scroll as never, 7)
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(1)

      // Delete m8 -> no remaining confirmed rows after boundary -> button disappears
      ctx.net.event({
        type: 'message',
        seq: 10,
        kind: 'delete',
        message: { ...messages[7], deleted: true, version: 10 },
      })
      await settle()
      setRowGeometry(ctx.scroll as never, 6)
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(0)
      expect(buttonsByText(ctx.host, '最初の未読へ ↑')).toHaveLength(0)
      expect(ctx.getAvailable()).toBe(false)
    } finally {
      await ctx.cleanup()
    }
  })

  it('works in TopicView (トピック view) and never appears in ReplyPanel', async () => {
    const net = fakeNetwork()
    const topicMessages = Array.from({ length: 10 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      topic_id: 't1',
      sender: 'other',
      body: `topic msg ${i + 1}`,
    }))
    const history_generation = topicMessages[0].history_generation
    const topicSummary = {
      id: 't1',
      name: '設計相談',
      first_seq: 1,
      last_seq: 10,
      message_count: 10,
      latest_message: topicMessages[9],
      read_seq: 4,
      unread_count: 6,
      mention_unread_count: 0,
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 10, observed_seq: 10, messages: topicMessages, has_more: false })
    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation,
      as_of_seq: 10,
      observed_seq: 10,
      has_more: false,
      items: [{ kind: 'topic', topic: topicSummary }],
    })
    net.topicLists.c1 = ok({ history_generation, as_of_seq: 10, observed_seq: 10, has_more: false, topics: [topicSummary] })
    net.topicSummaries['c1:t1'] = ok({ history_generation, as_of_seq: 10, observed_seq: 10, topic: topicSummary })
    net.topicMessages['c1:t1'] = ok({ history_generation, as_of_seq: 10, observed_seq: 10, messages: topicMessages, has_more: false })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 10,
      read_seq: 10,
      unread_count: 6,
      main_unread_count: 0,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options('me') })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 10)
    await session.topics.loadList('c1')
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const topicInst = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: ch,
        topics,
        unread,
        channelId: 'c1',
        topicId: 't1',
        topicName: '設計相談',
        topicStatus: 'ready',
        selfId: 'me',
      },
    })
    try {
      await settle()
      await flushFrames(2)
      await settle()
      const scroll = host.querySelector('.topic-view__scroll')!
      setRowGeometry(scroll as never, 10)
      scroll.scrollTop = 420
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      buttonsByText(host, '最初の未読へ ↑')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await flushFrames(5)
      // First unread is m5 (index 4 * 60 = 240)
      expect(scroll.scrollTop).toBe(240)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(0)
    } finally {
      await unmount(topicInst)
    }

    // ReplyPanel never renders 最初の未読へ
    const replyHost = dom.doc.createElement('div')
    dom.doc.body.appendChild(replyHost)
    const replies = repliesAdapter(session.replies, 'c1', session.replyCounts)
    const replyInst = mount(ReplyPanel, {
      target: replyHost as unknown as Element,
      props: {
        channel: ch,
        replies,
        channelId: 'c1',
        anchorMessageId: 'id1',
        selfId: 'me',
      },
    })
    try {
      await settle()
      expect(buttonsByText(replyHost, '最初の未読へ ↑')).toHaveLength(0)
      expect(buttonsByText(replyHost, '最初の未読へ ↓')).toHaveLength(0)
    } finally {
      await unmount(replyInst)
      session.close()
    }
  })

  it('evicted target in Timeline shows ↑, handles older fetch failure with retryable banner, and reveals on retry', async () => {
    const olderMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `old ${i + 1}`,
    }))
    const newerMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 7, 'c1'),
      sender: 'other',
      body: `new ${i + 7}`,
    }))
    const allMessages = [...olderMessages, ...newerMessages]
    const history_generation = allMessages[0].history_generation

    const net = fakeNetwork()
    let failOlder = false
    let pageCalls = 0
    const baseOptions = net.options('me')
    const customTopicsApi = {
      ...baseOptions.topicsApi!,
      async listTimeline(_channelId: string, query?: { before_position?: number }) {
        if (query?.before_position !== undefined) {
          pageCalls++
          if (failOlder) {
            return { ok: false as const, kind: 'http' as const, status: 500, error: 'internal_error' }
          }
          const older = allMessages.filter((m) => m.created_seq < query.before_position!)
          return ok({
            authors: { identities: [] },
            history_generation,
            as_of_seq: 12,
            observed_seq: 12,
            has_more: false,
            items: older.map((message) => ({ kind: 'message' as const, message })),
          })
        }
        return ok({
          authors: { identities: [] },
          history_generation,
          as_of_seq: 12,
          observed_seq: 12,
          has_more: true,
          items: newerMessages.map((message) => ({ kind: 'message' as const, message })),
        })
      },
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 12, observed_seq: 12, messages: newerMessages, has_more: true })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 12,
      read_seq: 2,
      unread_count: 10,
      main_unread_count: 10,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...baseOptions, topicsApi: customTopicsApi })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 12)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const inst = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
    })
    try {
      // Initial positioning loads older page to find id3 (first unread after read_seq 2)
      await settle()
      await flushFrames(3)
      expect(pageCalls).toBe(1)

      // Simulate eviction: reload latest window only (id7..id12, has_more: true) while visit stays open
      await session.topics.loadMainLatest('c1')
      await settle()
      const scroll = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll as never, 6)
      scroll.scrollTop = 160
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      // First jump attempt fails older page fetch -> keeps scroll, shows existing retryable error, keeps button
      failOlder = true
      buttonsByText(host, '最初の未読へ ↑')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await settle()
      await flushFrames(2)
      expect(scroll.scrollTop).toBe(160)
      expect(host.textContent).toContain('以前のメッセージを読み込めませんでした。')
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      // Retry succeeds -> loads older page, reveals id3 and focuses it
      failOlder = false
      buttonsByText(host, '最初の未読へ ↑')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await settle()
      setRowGeometry(scroll as never, 12)
      await flushFrames(5)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id3')
    } finally {
      await unmount(inst)
      session.close()
    }
  })

  it('cancelled evicted jump does not publish history error into a later visit of the same Channel, while non-jump history errors still publish', async () => {
    const olderMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `old ${i + 1}`,
    }))
    const newerMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 7, 'c1'),
      sender: 'other',
      body: `new ${i + 7}`,
    }))
    const allMessages = [...olderMessages, ...newerMessages]
    const history_generation = allMessages[0].history_generation

    const net = fakeNetwork()
    let holdNextOlder = false
    let failNonJumpOlder = false
    let resolveHeldOlder!: (value: unknown) => void
    const baseOptions = net.options('me')
    const customTopicsApi = {
      ...baseOptions.topicsApi!,
      async listTimeline(_channelId: string, query?: { before_position?: number }) {
        if (query?.before_position !== undefined) {
          if (holdNextOlder) {
            holdNextOlder = false
            return await new Promise<never>((resolve) => {
              resolveHeldOlder = resolve as (value: unknown) => void
            })
          }
          if (failNonJumpOlder) {
            return { ok: false as const, kind: 'http' as const, status: 500, error: 'internal_error' }
          }
          const older = allMessages.filter((m) => m.created_seq < query.before_position!)
          return ok({
            authors: { identities: [] },
            history_generation,
            as_of_seq: 12,
            observed_seq: 12,
            has_more: false,
            items: older.map((message) => ({ kind: 'message' as const, message })),
          })
        }
        return ok({
          authors: { identities: [] },
          history_generation,
          as_of_seq: 12,
          observed_seq: 12,
          has_more: true,
          items: newerMessages.map((message) => ({ kind: 'message' as const, message })),
        })
      },
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 12, observed_seq: 12, messages: newerMessages, has_more: true })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 12,
      read_seq: 2,
      unread_count: 10,
      main_unread_count: 10,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...baseOptions, topicsApi: customTopicsApi })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 12)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const inst1 = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
    })
    let inst2: ReturnType<typeof mount> | null = null
    try {
      await settle()
      await flushFrames(3)

      // Evict older rows while visit stays open
      await session.topics.loadMainLatest('c1')
      await settle()
      const scroll1 = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll1 as never, 6)
      scroll1.scrollTop = 160
      scroll1.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      // Start evicted jump; hold its older-page request
      holdNextOlder = true
      buttonsByText(host, '最初の未読へ ↑')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await settle()

      // Switch away (e.g. open Topic in same Channel -> Timeline unmounts while Channel stays watched), then return to Main
      await unmount(inst1)
      await settle()
      inst2 = mount(Timeline, {
        target: host as unknown as Element,
        props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
      })
      await settle()

      // Fail the cancelled jump's older-page request -> must NOT publish shared error into the new visit
      resolveHeldOlder({ ok: false, kind: 'http', status: 500, error: 'internal_error' })
      await settle()
      await flushFrames(2)
      expect(session.topics.get('c1').main.error).toBe(false)
      expect(host.textContent).not.toContain('以前のメッセージを読み込めませんでした。')

      // Non-jump history load failure still publishes the shared error normally
      failNonJumpOlder = true
      await session.topics.loadMain('c1')
      await settle()
      expect(session.topics.get('c1').main.error).toBe(true)
      expect(host.textContent).toContain('以前のメッセージを読み込めませんでした。')
    } finally {
      if (inst2) await unmount(inst2)
      session.close()
    }
  })

  it('double-clicking evicted 最初の未読へ ↑ joins the in-flight older page and reveals the marker row', async () => {
    const olderMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `old ${i + 1}`,
    }))
    const newerMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 7, 'c1'),
      sender: 'other',
      body: `new ${i + 7}`,
    }))
    const allMessages = [...olderMessages, ...newerMessages]
    const history_generation = allMessages[0].history_generation

    const net = fakeNetwork()
    let pageCalls = 0
    let holdNextOlder = false
    let releaseOlder!: () => void
    const baseOptions = net.options('me')
    const customTopicsApi = {
      ...baseOptions.topicsApi!,
      async listTimeline(_channelId: string, query?: { before_position?: number }) {
        if (query?.before_position !== undefined) {
          pageCalls++
          if (holdNextOlder) {
            holdNextOlder = false
            await new Promise<void>((resolve) => {
              releaseOlder = resolve
            })
          }
          const older = allMessages.filter((m) => m.created_seq < query.before_position!)
          return ok({
            authors: { identities: [] },
            history_generation,
            as_of_seq: 12,
            observed_seq: 12,
            has_more: false,
            items: older.map((message) => ({ kind: 'message' as const, message })),
          })
        }
        return ok({
          authors: { identities: [] },
          history_generation,
          as_of_seq: 12,
          observed_seq: 12,
          has_more: true,
          items: newerMessages.map((message) => ({ kind: 'message' as const, message })),
        })
      },
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 12, observed_seq: 12, messages: newerMessages, has_more: true })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 12,
      read_seq: 2,
      unread_count: 10,
      main_unread_count: 10,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...baseOptions, topicsApi: customTopicsApi })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 12)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const inst = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
    })
    try {
      await settle()
      await flushFrames(3)
      expect(pageCalls).toBe(1)

      await session.topics.loadMainLatest('c1')
      await settle()
      const scroll = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll as never, 6)
      scroll.scrollTop = 160
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      // Double-click while the older page is in flight
      holdNextOlder = true
      const btn = buttonsByText(host, '最初の未読へ ↑')[0]
      btn.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      btn.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await settle()
      expect(pageCalls).toBe(2)

      releaseOlder()
      await settle()
      setRowGeometry(scroll as never, 12)
      await flushFrames(5)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id3')
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(0)
    } finally {
      await unmount(inst)
      session.close()
    }
  })

  it('deleting the oldest retained unread row reveals its retained successor without fetching, and a Move after advancing reads keeps the visit control', async () => {
    const messages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 5, 'c1'),
      sender: 'other',
      body: `msg ${i + 5}`,
    }))
    const history_generation = messages[0].history_generation
    const net = fakeNetwork()
    let olderFetchCalls = 0
    let activeMessages = messages
    let activeAsOfSeq = 10
    const baseOptions = net.options('me')
    const customTopicsApi = {
      ...baseOptions.topicsApi!,
      async listTimeline(_channelId: string, query?: { before_position?: number }) {
        if (query?.before_position !== undefined) {
          olderFetchCalls++
        }
        return ok({
          authors: { identities: [] },
          history_generation,
          as_of_seq: activeAsOfSeq,
          observed_seq: activeAsOfSeq,
          has_more: true,
          items: activeMessages.map((message) => ({ kind: 'message' as const, message })),
        })
      },
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 10, observed_seq: 10, messages, has_more: true })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 10,
      read_seq: 4,
      unread_count: 6,
      main_unread_count: 6,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...baseOptions, topicsApi: customTopicsApi })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 10)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const inst = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
    })
    try {
      await settle()
      await flushFrames(3)
      const scroll = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll as never, 6)
      // Scroll down so id5 (index 0, 0..60) is above viewport
      scroll.scrollTop = 160
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      // Delete oldest retained row (id5) while has_more is true -> id6 is retained successor, no fetch!
      net.event({
        type: 'message',
        seq: 11,
        kind: 'delete',
        message: { ...messages[0], deleted: true, version: 11 },
      })
      await settle()
      setRowGeometry(scroll as never, 5)
      scroll.scrollTop = 100
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      const callsBeforeJump = olderFetchCalls
      buttonsByText(host, '最初の未読へ ↑')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await settle()
      await flushFrames(5)
      expect(olderFetchCalls).toBe(callsBeforeJump)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id6')

      // Advance reads to id10, then deliver a Move so unread.ts clears & recomputes live boundary to 10 (unreadAtEntry = 0)
      scroll.scrollTop = 100
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      activeMessages = messages.slice(1, 5)
      activeAsOfSeq = 12
      net.unreadChannels.c1 = {
        ...net.unreadChannels.c1,
        as_of_seq: 12,
        read_seq: 10,
        unread_count: 0,
        main_unread_count: 0,
      }
      net.event({
        type: 'message',
        kind: 'move',
        seq: 12,
        version: 12,
        channel_id: 'c1',
        history_generation,
        operation_id: '00000000-0000-4000-8000-000000000777',
        root_id: messages[5].id,
        source_topic_id: null,
        destination_topic_id: 't-moved',
      })
      await settle()
      setRowGeometry(scroll as never, 4)
      scroll.scrollTop = 100
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      // Visit's entry-snapshot marker (id6) is still valid and above viewport even after unread boundary recomputed to 10!
      expect(session.unread.get('c1').entry?.boundary).toBe(10)
      expect(session.unread.get('c1').entry?.unreadAtEntry).toBe(0)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)
    } finally {
      await unmount(inst)
      session.close()
    }
  })

  it('jumping down to an offscreen marker near the end of history clamps scroll, focuses the row, and hides the control', async () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `msg ${i + 1}`,
    }))
    // First unread is id9 (index 8, y = 480..540) in a 600px list with 200px viewport (max scrollTop = 400)
    const ctx = await mountMainTimeline({ messages, readSeq: 8, unreadCount: 2 })
    try {
      ctx.scroll.scrollTop = 0
      ctx.scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(1)
      expect(ctx.getAvailable()).toBe(true)

      buttonsByText(ctx.host, '最初の未読へ ↓')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      await flushFrames(5)
      await settle()
      // Clamped to scrollHeight - clientHeight = 600 - 200 = 400 (as close to the top as scrolling allows)
      expect(ctx.scroll.scrollTop).toBe(400)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id9')
      expect(buttonsByText(ctx.host, '最初の未読へ ↓')).toHaveLength(0)
      expect(buttonsByText(ctx.host, '最初の未読へ ↑')).toHaveLength(0)
      expect(ctx.getAvailable()).toBe(false)
    } finally {
      await ctx.cleanup()
    }
  })

  it('DM jump after history reset loads the fresh window instead of joining a held older-page request', async () => {
    const gen1 = record(1, 'dm1').history_generation
    const gen2 = '00000000-0000-4000-8000-000000000516'
    const makeMsgs = (gen: string, start: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        ...record(start + i, 'dm1'),
        history_generation: gen,
        sender: 'other',
        body: `${gen.slice(-1)} msg ${start + i}`,
      }))
    const gen1All = makeMsgs(gen1, 1, 12)
    const gen2Older = makeMsgs(gen2, 1, 6)
    const gen2Newer = makeMsgs(gen2, 7, 6)
    const gen2All = [...gen2Older, ...gen2Newer]

    let currentGen = gen1
    let latestReturnsEvicted = false
    let holdGen1Older = false
    const gen1OlderGate: { release?: () => void } = {}
    let gen2OlderCalls = 0
    const sockets: Array<{ onReady(): void; onEvent(e: unknown): void }> = []
    const sync = createSync({
      selfId: 'me',
      connect(handlers) {
        sockets.push(handlers)
        return { send() {}, close() {} }
      },
      api: {
        listChannelEvents: async () => ok({ history_generation: currentGen, events: [], has_more: false }),
        sendMessage: async () => ({ ok: false, kind: 'network' }),
        async listMessages(_channelId, query) {
          if (query?.before_seq !== undefined) {
            if (currentGen === gen1 && holdGen1Older) {
              holdGen1Older = false
              await new Promise<void>((resolve) => {
                gen1OlderGate.release = resolve
              })
              return ok({ history_generation: gen1, as_of_seq: 12, observed_seq: 12, messages: [], has_more: false })
            }
            if (currentGen === gen2) {
              gen2OlderCalls++
              return ok({ history_generation: gen2, as_of_seq: 12, observed_seq: 12, messages: gen2Older, has_more: false })
            }
          }
          if (currentGen === gen1) {
            return ok({ history_generation: gen1, as_of_seq: 12, observed_seq: 12, messages: gen1All, has_more: true })
          }
          const messages = latestReturnsEvicted ? gen2Newer : gen2All
          const seq = latestReturnsEvicted ? 699 : 12
          return ok({ history_generation: gen2, as_of_seq: seq, observed_seq: seq, messages, has_more: true })
        },
      },
    })
    const unread = createUnread(sync, {
      isDm: (id) => id === 'dm1',
      api: {
        listChannels: async () =>
          ok({
            history_generation: currentGen,
            channels: [
              {
                ...channel('dm1', 'DM'),
                history_generation: currentGen,
                as_of_seq: 12,
                read_seq: 2,
                unread_count: 10,
                main_unread_count: 10,
                mention_unread_count: 0,
                main_mention_unread_count: 0,
              },
            ],
          }),
        markRead: async (_scope, body) => ok({ ...body, history_generation: currentGen }),
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
      },
    })

    sync.start()
    sockets.at(-1)!.onReady()
    await settle()
    await sync.watch('dm1')
    sockets.at(-1)!.onEvent({ history_generation: gen1, type: 'subscribed', channel_id: 'dm1', caught_up_seq: 12 })
    await settle()

    // Hold an ordinary DM older-page request under gen1
    holdGen1Older = true
    const heldGen1Older = sync.getTimeline('dm1').loadOlder()
    await settle()
    expect(gen1OlderGate.release).toBeDefined()

    // Reset history to gen2 while gen1's older-page request is still held
    currentGen = gen2
    sync.observeHistoryGeneration(gen2)
    await settle()
    sockets.at(-1)!.onReady()
    await settle()
    await unread.refresh()
    await settle()
    sockets.at(-1)!.onEvent({ history_generation: gen2, type: 'subscribed', channel_id: 'dm1', caught_up_seq: 12 })
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(sync).channel('dm1')
    const unreadView = unreadAdapter(unread, 'dm1')
    const inst = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics: null, unread: unreadView, channelId: 'dm1', selfId: 'me' },
    }) as ReturnType<typeof mount> & { jumpToFirstUnread(): Promise<boolean> }
    try {
      await settle()
      await flushFrames(3)

      // Evict older rows in the fresh gen2 window by loading 600 newer messages (SYNC_MESSAGE_LIMIT)
      latestReturnsEvicted = true
      const gappedNewer = makeMsgs(gen2, 100, 600)
      gen2Newer.splice(0, gen2Newer.length, ...gappedNewer)
      await sync.getTimeline('dm1').loadLatest()
      await settle()
      const scroll = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll as never, 600)
      scroll.scrollTop = 160
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      // Jump must load gen2's older page and reveal id3 even while gen1's request is still held
      const jumpPromise = inst.jumpToFirstUnread()
      await settle()
      setRowGeometry(scroll as never, 606)
      await flushFrames(5)
      expect(await jumpPromise).toBe(true)
      expect(gen2OlderCalls).toBe(1)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id3')
    } finally {
      gen1OlderGate.release?.()
      await heldGen1Older
      await unmount(inst)
      unread.close()
      sync.close()
    }
  })

  it('jump does not finish on an obsolete older-page promise superseded by Latest in the same main window', async () => {
    const olderMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `old ${i + 1}`,
    }))
    const newerMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 7, 'c1'),
      sender: 'other',
      body: `new ${i + 7}`,
    }))
    const allMessages = [...olderMessages, ...newerMessages]
    const history_generation = allMessages[0].history_generation

    const net = fakeNetwork()
    let holdNextOlder = false
    let holdNextLatest = false
    const obsoleteOlderGate: { release?: () => void } = {}
    const latestGate: { release?: () => void } = {}
    let olderCallsAfterLatest = 0
    let latestResolved = false
    const baseOptions = net.options('me')
    const customTopicsApi = {
      ...baseOptions.topicsApi!,
      async listTimeline(_channelId: string, query?: { before_position?: number }) {
        if (query?.before_position !== undefined) {
          if (holdNextOlder) {
            holdNextOlder = false
            await new Promise<void>((resolve) => {
              obsoleteOlderGate.release = resolve
            })
          }
          if (latestResolved) olderCallsAfterLatest++
          const older = allMessages.filter((m) => m.created_seq < query.before_position!)
          return ok({
            authors: { identities: [] },
            history_generation,
            as_of_seq: 12,
            observed_seq: 12,
            has_more: false,
            items: older.map((message) => ({ kind: 'message' as const, message })),
          })
        }
        if (holdNextLatest) {
          holdNextLatest = false
          await new Promise<void>((resolve) => {
            latestGate.release = resolve
          })
          latestResolved = true
        }
        return ok({
          authors: { identities: [] },
          history_generation,
          as_of_seq: 12,
          observed_seq: 12,
          has_more: true,
          items: newerMessages.map((message) => ({ kind: 'message' as const, message })),
        })
      },
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 12, observed_seq: 12, messages: newerMessages, has_more: true })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 12,
      read_seq: 2,
      unread_count: 10,
      main_unread_count: 10,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...baseOptions, topicsApi: customTopicsApi })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 12)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const inst = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
    }) as ReturnType<typeof mount> & { jumpToFirstUnread(): Promise<boolean> }
    try {
      await settle()
      await flushFrames(3)

      // Evict older rows while visit stays open
      await session.topics.loadMainLatest('c1')
      await settle()
      const scroll = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll as never, 6)
      scroll.scrollTop = 160
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      // Start an older page, then supersede it with Latest in the same main window
      holdNextOlder = true
      const obsoleteOlder = session.topics.loadMain('c1')
      await settle()
      expect(obsoleteOlderGate.release).toBeDefined()

      holdNextLatest = true
      const latestPromise = session.topics.loadMainLatest('c1')
      await settle()
      expect(latestGate.release).toBeDefined()

      // Issue a jump while Latest is pending, then resolve the obsolete older page
      let jumpSettled = false
      let jumpResult: boolean | undefined
      const jumpPromise = inst.jumpToFirstUnread().then((res) => {
        jumpSettled = true
        jumpResult = res
        return res
      })
      await settle()

      obsoleteOlderGate.release?.()
      await obsoleteOlder
      await settle()
      // Jump must NOT finish on the obsolete older-page promise while Latest is still pending
      expect(jumpSettled).toBe(false)

      // Now let Latest finish; jump requests an older page for the new window and reveals id3
      latestGate.release?.()
      await latestPromise
      await settle()
      setRowGeometry(scroll as never, 12)
      await flushFrames(5)
      await jumpPromise
      expect(jumpResult).toBe(true)
      expect(olderCallsAfterLatest).toBe(1)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id3')
    } finally {
      obsoleteOlderGate.release?.()
      latestGate.release?.()
      await unmount(inst)
      session.close()
    }
  })

  it('second jump after a Move replaces the projection with the same Unread visit id requests history for the new window', async () => {
    const olderMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `old ${i + 1}`,
    }))
    const newerMessages = Array.from({ length: 6 }, (_, i) => ({
      ...record(i + 7, 'c1'),
      sender: 'other',
      body: `new ${i + 7}`,
    }))
    const allMessages = [...olderMessages, ...newerMessages]
    const history_generation = allMessages[0].history_generation

    const net = fakeNetwork()
    let holdNextOlder = false
    const retiredOlderGate: { release?: () => void } = {}
    let moved = false
    let olderCallsAfterMove = 0
    const baseOptions = net.options('me')
    const customTopicsApi = {
      ...baseOptions.topicsApi!,
      async listTimeline(_channelId: string, query?: { before_position?: number }) {
        if (query?.before_position !== undefined) {
          if (holdNextOlder) {
            holdNextOlder = false
            await new Promise<void>((resolve) => {
              retiredOlderGate.release = resolve
            })
            return ok({
              authors: { identities: [] },
              history_generation,
              as_of_seq: 12,
              observed_seq: 12,
              has_more: false,
              items: olderMessages.map((message) => ({ kind: 'message' as const, message })),
            })
          }
          if (moved) olderCallsAfterMove++
          const older = allMessages.filter((m) => m.created_seq < query.before_position!)
          return ok({
            authors: { identities: [] },
            history_generation,
            as_of_seq: moved ? 13 : 12,
            observed_seq: moved ? 13 : 12,
            has_more: false,
            items: older.map((message) => ({ kind: 'message' as const, message })),
          })
        }
        const activeNewer = moved ? newerMessages.slice(0, 5) : newerMessages
        return ok({
          authors: { identities: [] },
          history_generation,
          as_of_seq: moved ? 13 : 12,
          observed_seq: moved ? 13 : 12,
          has_more: true,
          items: activeNewer.map((message) => ({ kind: 'message' as const, message })),
        })
      },
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 12, observed_seq: 12, messages: newerMessages, has_more: true })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 12,
      read_seq: 2,
      unread_count: 10,
      main_unread_count: 10,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...baseOptions, topicsApi: customTopicsApi })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 12)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const inst = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
    }) as ReturnType<typeof mount> & { jumpToFirstUnread(): Promise<boolean> }
    try {
      await settle()
      await flushFrames(3)

      // Evict older rows while visit stays open
      await session.topics.loadMainLatest('c1')
      await settle()
      const scroll = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll as never, 6)
      scroll.scrollTop = 160
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      const visitIdBeforeMove = session.unread.get('c1').entry?.id
      expect(visitIdBeforeMove).toBeDefined()

      // First jump holds an older-page request on the pre-Move window
      holdNextOlder = true
      const firstJump = inst.jumpToFirstUnread()
      await settle()
      expect(retiredOlderGate.release).toBeDefined()

      // Deliver a Move that replaces the projection window while keeping the same Unread visit id
      moved = true
      net.unreadChannels.c1 = { ...net.unreadChannels.c1, as_of_seq: 13 }
      net.event({
        type: 'message',
        kind: 'move',
        seq: 13,
        version: 13,
        channel_id: 'c1',
        history_generation,
        operation_id: '00000000-0000-4000-8000-000000000888',
        root_id: newerMessages[5].id,
        source_topic_id: null,
        destination_topic_id: 't-moved',
      })
      await settle()
      setRowGeometry(scroll as never, 5)
      scroll.scrollTop = 160
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(session.unread.get('c1').entry?.id).toBe(visitIdBeforeMove)

      // Second jump must request history for the new window without waiting on the retired window's promise
      const secondJump = inst.jumpToFirstUnread()
      await settle()
      setRowGeometry(scroll as never, 11)
      await flushFrames(5)
      expect(await secondJump).toBe(true)
      expect(olderCallsAfterMove).toBe(1)
      const focusedRow = dom.doc.activeElement as { closest?: (sel: string) => { getAttribute: (k: string) => string | null } | null } | null
      expect(focusedRow?.closest?.('[data-message-id]')?.getAttribute('data-message-id')).toBe('id3')

      retiredOlderGate.release?.()
      expect(await firstJump).toBe(false)
    } finally {
      retiredOlderGate.release?.()
      await unmount(inst)
      session.close()
    }
  })

  it('persistent failure during a jump-started main re-anchor makes 1 request and shows a visible error', async () => {
    const initialMessages = Array.from({ length: 10 }, (_, i) => ({
      ...record(i + 1, 'c1'),
      sender: 'other',
      body: `msg ${i + 1}`,
    }))
    const history_generation = initialMessages[0].history_generation

    const net = fakeNetwork()
    let failReanchor = false
    let reanchorCalls = 0
    const baseOptions = net.options('me')
    const customTopicsApi = {
      ...baseOptions.topicsApi!,
      async listTimeline(_channelId: string, query?: { before_position?: number }) {
        if (failReanchor) {
          reanchorCalls++
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          return { ok: false as const, kind: 'network' as const }
        }
        return ok({
          authors: { identities: [] },
          history_generation,
          as_of_seq: 10,
          observed_seq: 10,
          has_more: false,
          items: initialMessages.map((message) => ({ kind: 'message' as const, message })),
        })
      },
    }
    net.pages.c1 = ok({ history_generation, as_of_seq: 10, observed_seq: 10, messages: initialMessages, has_more: false })
    net.unreadChannels.c1 = {
      ...channel('c1', 'general'),
      history_generation,
      as_of_seq: 10,
      read_seq: 2,
      unread_count: 8,
      main_unread_count: 8,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }

    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...baseOptions, topicsApi: customTopicsApi })
    net.lists[0].resolve(ok({ history_generation, channels: [channel('c1', 'general')] }))
    net.socket.onReady()
    await settle()
    await session.sync.watch('c1')
    net.subscribed('c1', 10)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ch = syncAdapter(session.sync).channel('c1')
    const topics = topicsAdapter(session.topics, 'c1')
    const unread = unreadAdapter(session.unread, 'c1')
    const inst = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, unread, channelId: 'c1', selfId: 'me' },
    }) as ReturnType<typeof mount> & { jumpToFirstUnread(): Promise<boolean> }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await settle()
      await flushFrames(3)

      // Push oldest retained row past the paging snapshot (as_of_seq = 10) via live Messages
      for (let seq = 11; seq <= 420; seq++) {
        net.event({
          type: 'message',
          seq,
          kind: 'create',
          message: { ...record(seq, 'c1'), sender: 'other', body: `live ${seq}` },
        })
      }
      await settle()
      const firstLine = session.topics.get('c1').lines[0]
      expect(firstLine?.kind === 'message' && firstLine.message.created_seq > 10).toBe(true)

      const scroll = host.querySelector('.timeline-scroll')!
      setRowGeometry(scroll as never, session.topics.get('c1').lines.length)
      scroll.scrollTop = 200
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      await flushFrames(2)
      expect(buttonsByText(host, '最初の未読へ ↑')).toHaveLength(1)

      failReanchor = true
      const jumpResult = await Promise.race([
        inst.jumpToFirstUnread(),
        new Promise<'looped'>((resolve) => {
          timer = setTimeout(() => resolve('looped'), 150)
        }),
      ])
      await settle()
      expect(jumpResult).toBe(false)
      expect(reanchorCalls).toBe(1)
      expect(session.topics.get('c1').main.error).toBe(true)
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('以前のメッセージを読み込めませんでした。')
    } finally {
      if (timer) clearTimeout(timer)
      await unmount(inst)
      session.close()
    }
  })
})
