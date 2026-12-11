import { flushSync, mount, tick, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { MAIN_MESSAGE_LIMIT, REPLY_MESSAGE_LIMIT } from './protocol-types'
import { channel, fakeNetwork, ok, record, sentBy, settle } from './adapter-test-helpers.svelte'
import { dm } from './dm-test-helpers'
import { repliesAdapter } from './replies.svelte'
import type { SearchPresentation } from './search-anchor.svelte'
import { createSession } from './session'
import { syncAdapter } from './sync.svelte'
import { buttonsByText, installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'
import ReplyPanel from './ReplyPanel.svelte'
import Timeline from './Timeline.svelte'
import TopicView from './TopicView.svelte'
import { topicsAdapter, type TopicsAdapter } from './topics.svelte'
import { unreadAdapter } from './unread.svelte'
import { deferred } from './unread-test-helpers'

const dom = installMiniDom()

it('keeps a full Main projection attached when an own send re-pins before the next scroll event (#1274)', async () => {
  const net = fakeNetwork()
  const messages = Array.from({ length: MAIN_MESSAGE_LIMIT }, (_, i) => record(i + 1, 'A'))
  const history_generation = messages[0].history_generation
  net.pages.A = ok({ history_generation, as_of_seq: MAIN_MESSAGE_LIMIT, observed_seq: MAIN_MESSAGE_LIMIT, messages, has_more: false })
  const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
  net.lists[0].resolve(ok({ history_generation, channels: [channel('A')] }))
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  try {
    net.socket.onReady()
    await settle()
    await session.sync.watch('A')
    net.subscribed('A', MAIN_MESSAGE_LIMIT)
    await settle()
    expect(session.topics.get('A').lines).toHaveLength(MAIN_MESSAGE_LIMIT)

    const ch = syncAdapter(session.sync).channel('A')
    const topics = topicsAdapter(session.topics, 'A')
    const bindMainPin = vi.spyOn(topics, 'bindMainPin')
    const instance = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics, channelId: 'A', selfId: 'me' },
    })
    try {
      await settle()
      const scroll = host.querySelector('.timeline-scroll')!
      scroll.scrollHeight = 4000
      scroll.clientHeight = 600
      scroll.scrollTop = 1000
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      expect(bindMainPin.mock.lastCall?.[0]()).toBe(false)

      ch.setDraft('own Message')
      host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
      await settle()
      const send = net.sends[0]
      const confirmed = sentBy('me', MAIN_MESSAGE_LIMIT + 1, send.body.client_message_id, send.body.body)
      // Confirm after pending sync, before HTTP completion or another DOM scroll event.
      net.event({ type: 'message', seq: confirmed.created_seq, kind: 'create', message: confirmed })
      try {
        expect(session.topics.get('A').main.hasNewer).toBe(false)
        expect(session.topics.get('A').lines.at(-1)).toMatchObject({ kind: 'message', message: { id: confirmed.id } })
      } finally {
        send.resolve(ok(confirmed))
        await settle()
      }
    } finally {
      await unmount(instance)
    }
  } finally {
    session.close()
  }
})

it.each(['send', 'new Messages button'])('reloads a full, unpinned DM projection via %s', async (action) => {
  vi.useFakeTimers()
  const net = fakeNetwork()
  const messages = Array.from({ length: MAIN_MESSAGE_LIMIT }, (_, i) => record(i + 1, 'D'))
  const { history_generation } = messages[0]
  net.pages.D = ok({ history_generation, as_of_seq: MAIN_MESSAGE_LIMIT, observed_seq: MAIN_MESSAGE_LIMIT, messages, has_more: false })
  const direct = dm('D', {
    history_generation,
    as_of_seq: MAIN_MESSAGE_LIMIT, read_seq: MAIN_MESSAGE_LIMIT,
    unread_count: 0, main_unread_count: 0,
  })
  const { id, kind, peer } = direct
  const session = createSession({
    selfId: 'me', onEnded: vi.fn(), ...net.options(),
    dmsApi: {
      list: async () => ok({ history_generation, dms: [direct], next_cursor: null }),
      changes: async ({ lane }) => ok({ dms: [{ id, kind, peer }], caught_up: true, next_cursor: lane }),
      open: async () => ok(direct),
    },
  })
  net.lists[0].resolve(ok({ history_generation, channels: [] }))
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  try {
    net.socket.onReady()
    net.event({ type: 'activity_ready' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(session.dms.get().rows[0]?.identity).toMatchObject({ id: 'D', kind: 'dm' })
    session.dms.select('D')
    await settle()
    net.subscribed('D', MAIN_MESSAGE_LIMIT)
    await settle()
    await session.topics.loadMainLatest('D')
    expect(session.topics.get('D').lines).toHaveLength(MAIN_MESSAGE_LIMIT)

    const ch = syncAdapter(session.sync).channel('D')
    const projection = topicsAdapter(session.topics, 'D')
    const loadLatest = vi.spyOn(projection, 'loadMainLatest')
    const bindMainPin = vi.spyOn(projection, 'bindMainPin')
    const instance = mount(Timeline, {
      target: host as unknown as Element,
      props: { channel: ch, topics: null, projection, channelId: 'D', selfId: 'me' },
    })
    try {
      await settle()
      const scroll = host.querySelector('.timeline-scroll')!
      scroll.scrollHeight = 4000
      scroll.clientHeight = 600
      scroll.scrollTop = 3400
      scroll.dispatchEvent(new MiniDomEvent('wheel', { deltaY: -1 }))
      scroll.scrollTop = 1000
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      expect(bindMainPin.mock.lastCall?.[0]()).toBe(false)
      const arrival = { ...record(MAIN_MESSAGE_LIMIT + 1, 'D'), sender: direct.peer.id }
      net.event({ type: 'message', seq: arrival.created_seq, kind: 'create', message: arrival })
      await settle()
      expect(session.topics.get('D').main).toMatchObject({ hasNewer: true, newerCount: 1 })

      let latest = arrival
      if (action === 'send') {
        ch.setDraft('own DM')
        host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
        await settle()
        const send = net.sends[0]
        latest = sentBy('me', arrival.created_seq + 1, send.body.client_message_id, send.body.body, 'D')
        send.resolve(ok(latest))
      }
      net.pages.D = ok({
        history_generation, as_of_seq: latest.created_seq, observed_seq: latest.created_seq,
        messages: [...messages, arrival, ...(latest === arrival ? [] : [latest])],
        has_more: false,
      })
      if (action === 'new Messages button') {
        const [button] = buttonsByText(host, '新着 1件 ↓')
        expect(button).toBeDefined()
        button.click()
      }
      await settle()
      expect(loadLatest).toHaveBeenCalledOnce()
      expect(session.topics.get('D').main.hasNewer).toBe(false)
      expect(session.topics.get('D').lines.at(-1)).toMatchObject({ kind: 'message', message: { id: latest.id } })
    } finally {
      await unmount(instance)
    }
  } finally {
    session.close()
  }
})

it('keeps the active Topic pin in sync across Search and a Topic switch (#1274)', async () => {
  const net = fakeNetwork()
  const first = { ...record(1, 'A'), topic_id: 'T1' }
  const second = { ...record(2, 'A'), topic_id: 'T2' }
  const { history_generation } = first
  net.pages.A = ok({ history_generation, as_of_seq: 2, observed_seq: 2, messages: [first, second], has_more: false })
  const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
  net.lists[0].resolve(ok({ history_generation, channels: [channel('A')] }))
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  try {
    net.socket.onReady()
    await settle()
    await session.sync.watch('A')
    net.subscribed('A', 2)
    await settle()
    const topics = topicsAdapter(session.topics, 'A')
    const bindTopicPin = vi.spyOn(topics, 'bindTopicPin')
    const props = $state({
      channel: syncAdapter(session.sync).channel('A'), topics, channelId: 'A',
      topicId: 'T1', topicName: 'T1', selfId: 'me', search: undefined as SearchPresentation | undefined,
    })
    const instance = mount(TopicView, { target: host as unknown as Element, props })
    try {
      await settle()
      bindTopicPin.mockClear()
      const target = { channelId: 'A', topicId: 'T1', messageId: first.id, createdSeq: 1 }
      props.search = {
        target,
        view: {
          target, visit: Symbol('search'), status: 'ready', lines: [], messages: [first], reply: undefined,
          hasOlder: false, hasNewer: false, detached: false, paging: false, pageError: undefined, asOfSeq: 2,
        },
        loadOlder: async () => {}, loadNewer: async () => {}, retry: async () => {}, latest: () => {},
      }
      await settle()
      const scroll = host.querySelector('.topic-view__scroll')!
      scroll.scrollHeight = 4000
      scroll.clientHeight = 600
      scroll.scrollTop = 1000
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      expect(bindTopicPin).not.toHaveBeenCalled()

      props.search = undefined
      props.topicId = props.topicName = 'T2'
      await settle()
      expect(bindTopicPin.mock.calls.map(([topicId]) => topicId)).toEqual(['T2'])
      expect(bindTopicPin.mock.lastCall?.[1]()).toBe(true)
    } finally {
      await unmount(instance)
    }
  } finally {
    session.close()
  }
})

it('keeps a full Reply window attached when an own Reply is confirmed before the next scroll event (#1274)', async () => {
  await replyAtCap('echo', false)
  await replyAtCap('ack', false)
  await replyAtCap('echo', true)
})

async function replyAtCap(proof: 'echo' | 'ack', userScroll: boolean) {
  const net = fakeNetwork()
  const root = record(1, 'A')
  const replyToRoot = { reply_to: root.id, reply_root_id: root.id }
  const messages = [root, ...Array.from({ length: REPLY_MESSAGE_LIMIT - 1 }, (_, i) => ({
    ...record(i + 2, 'A'), ...replyToRoot,
  }))]
  const { history_generation } = root
  net.pages.A = ok({ history_generation, as_of_seq: REPLY_MESSAGE_LIMIT, observed_seq: REPLY_MESSAGE_LIMIT, messages, has_more: false })
  const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
  net.lists[0].resolve(ok({ history_generation, channels: [channel('A')] }))
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  try {
    net.socket.onReady()
    await settle()
    await session.sync.watch('A')
    net.subscribed('A', REPLY_MESSAGE_LIMIT)
    const replies = repliesAdapter(session.replies, 'A')
    await replies.open(root)
    const ch = syncAdapter(session.sync).channel('A')
    const bindPin = vi.spyOn(replies, 'bindPin')
    const instance = mount(ReplyPanel, { target: host as unknown as Element, props: {
      channel: ch, replies, channelId: 'A', anchorMessageId: root.id, resolvedAnchor: root, selfId: 'me',
    } })
    try {
      await settle()
      expect(session.replies.get('A').messages).toHaveLength(REPLY_MESSAGE_LIMIT)
      const scroll = host.querySelector('.reply-panel__scroll')!
      scroll.scrollHeight = 4000
      scroll.clientHeight = 600
      scroll.scrollTop = 1000
      scroll.dispatchEvent(new MiniDomEvent('scroll'))
      expect(bindPin.mock.lastCall?.[1]()).toBe(false)
      replies.setPinned(false)

      ch.reply(root.id).setDraft('own Reply')
      host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
      await settle()
      const send = net.sends[0]
      const confirmed = {
        ...sentBy('me', REPLY_MESSAGE_LIMIT + 1, send.body.client_message_id, send.body.body), ...replyToRoot,
      }
      if (userScroll) {
        scroll.dispatchEvent(new MiniDomEvent('wheel', { deltaY: -1 }))
        scroll.scrollTop = 999
        scroll.dispatchEvent(new MiniDomEvent('scroll'))
      }
      if (proof === 'ack') {
        send.resolve(ok(confirmed))
        await settle()
      } else {
        net.event({ type: 'message', seq: confirmed.created_seq, kind: 'create', message: confirmed })
      }
      try {
        const view = session.replies.get('A')
        expect(view.pending).toHaveLength(0)
        expect(view.messages).toHaveLength(REPLY_MESSAGE_LIMIT)
        expect(view.hasNewer).toBe(userScroll)
        expect(view.messages.at(-1)?.id).toBe(userScroll ? messages.at(-1)?.id : confirmed.id)
        expect(view.messages[0]?.id).toBe(messages[userScroll ? 0 : 1].id)
      } finally {
        send.resolve(ok(confirmed))
        await settle()
        if (userScroll) expect(scroll.scrollTop).toBe(999)
      }
    } finally {
      await unmount(instance)
    }
  } finally {
    session.close()
  }
}

describe('Timeline and TopicView controller regressions (#842)', () => {
  it.each(['Timeline', 'TopicView'] as const)(
    '%s does not rerun the visibility effect into unread.visibility(true) on Unread updates while unselected',
    async (view) => {
      const net = fakeNetwork()
      const message = { ...record(1, 'A'), topic_id: view === 'TopicView' ? 'T' : null }
      net.pages.A = ok({
        history_generation: message.history_generation,
        as_of_seq: 1,
        observed_seq: 1,
        messages: [message],
        has_more: false,
      })
      const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
      net.lists[0].resolve(ok({ history_generation: message.history_generation, channels: [channel('A')] }))
      const host = dom.doc.createElement('div')
      dom.doc.body.appendChild(host)
      try {
        net.socket.onReady()
        await settle()
        net.subscribed('A', 1)
        const ch = syncAdapter(session.sync).channel('A')
        const unread = unreadAdapter(session.unread, 'A')
        const visibilitySpy = vi.spyOn(unread, 'visibility')
        const target = host as unknown as Element
        const instance =
          view === 'Timeline'
            ? mount(Timeline, {
                target,
                props: { channel: ch, channelId: 'A', selfId: 'me', unread, viewSelected: false },
              })
            : mount(TopicView, {
                target,
                props: {
                  channel: ch,
                  topics: topicsAdapter(session.topics, 'A'),
                  channelId: 'A',
                  topicId: 'T',
                  topicName: 'T',
                  selfId: 'me',
                  unread,
                  viewSelected: false,
                },
              })
        try {
          await settle()
          visibilitySpy.mockClear()

          // Trigger a reactive Unread state change while viewSelected is false.
          net.event({
            type: 'message',
            seq: 2,
            kind: 'create',
            message: { ...record(2, 'A'), sender: 'other', topic_id: view === 'TopicView' ? 'T' : null },
          })
          flushSync()
          await settle()

          expect(visibilitySpy).not.toHaveBeenCalled()
        } finally {
          await unmount(instance)
        }
      } finally {
        session.close()
      }
    },
  )

  it('Timeline jumpToBottom preserves merge-base await ordering without an extra microtask before tick()', async () => {
    const net = fakeNetwork()
    const message = { ...record(1, 'A'), topic_id: null }
    net.pages.A = ok({
      history_generation: message.history_generation,
      as_of_seq: 1,
      observed_seq: 1,
      messages: [message],
      has_more: false,
    })
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
    net.lists[0].resolve(ok({ history_generation: message.history_generation, channels: [channel('A')] }))
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    try {
      net.socket.onReady()
      await settle()
      net.subscribed('A', 1)

      const ch = syncAdapter(session.sync).channel('A')
      const baseTopics = topicsAdapter(session.topics, 'A')
      const loadDeferred = deferred<undefined>()
      const loadMainLatest = vi.fn(() => loadDeferred.promise)
      const topics: TopicsAdapter = {
        get state() {
          return baseTopics.state
        },
        mainWindowGeneration: baseTopics.mainWindowGeneration,
        topicWindowGeneration: baseTopics.topicWindowGeneration,
        loadMain: baseTopics.loadMain,
        loadMainLatest,
        loadTopic: baseTopics.loadTopic,
        loadTopicLatest: baseTopics.loadTopicLatest,
        loadList: baseTopics.loadList,
        loadSummary: baseTopics.loadSummary,
        ensureSummary: baseTopics.ensureSummary,
        retrySummary: baseTopics.retrySummary,
        bindMainPin: baseTopics.bindMainPin,
        bindTopicPin: baseTopics.bindTopicPin,
        setMainPinned: baseTopics.setMainPinned,
        setTopicPinned: baseTopics.setTopicPinned,
        releaseTopic: baseTopics.releaseTopic,
      }

      const makeSearch = (latest: () => void): SearchPresentation => {
        const target = { channelId: 'A', topicId: null, messageId: message.id, createdSeq: message.created_seq }
        const visit = Symbol('search')
        return {
          target,
          route: { visit, isCurrent: () => props.search?.route?.visit === visit, exit: () => { latest(); return true } },
          view: {
            target,
            visit,
            status: 'ready',
            lines: [{ kind: 'message', message }],
            messages: [message],
            reply: undefined,
            hasOlder: false,
            hasNewer: true,
            detached: true,
            paging: false,
            pageError: undefined,
            asOfSeq: 1,
          },
          loadOlder: async () => {},
          loadNewer: async () => {},
          retry: async () => {},
          latest,
        }
      }

      const props = $state({
        channel: ch,
        topics,
        channelId: 'A',
        selfId: 'me',
        search: undefined as SearchPresentation | undefined,
      })
      props.search = makeSearch(() => {
        props.search = undefined
      })

      const instance = mount(Timeline, { target: host as unknown as Element, props })
      try {
        await settle()
        const scrollEl = host.querySelector('.timeline-scroll') as unknown as {
          scrollTop: number
          scrollHeight: number
        }
        expect(scrollEl).not.toBeNull()
        const [latestButton] = buttonsByText(host, '最新のメッセージへ')
        expect(latestButton).toBeDefined()
        latestButton.click()
        await tick()
        expect(loadMainLatest).toHaveBeenCalledTimes(1)

        // Reset scrollTop while loadMainLatest is in flight so only jumpToBottom's final scroll moves it.
        scrollEl.scrollTop = 0
        scrollEl.scrollHeight = 800

        // The reopened Search owns the viewport before the previous Latest reaches its write.
        const reopened = makeSearch(() => {})
        void loadDeferred.promise.then(() => {
          void tick().then(() => {
            props.search = reopened
            flushSync()
          })
        })
        loadDeferred.resolve(undefined)
        await settle()

        expect(scrollEl.scrollTop).toBe(0)
        expect(props.search?.route?.visit).toBe(reopened.route?.visit)
      } finally {
        await unmount(instance)
      }
    } finally {
      session.close()
    }
  })

  it('warm switch-back loads the full main timeline when Timeline effect runs before sync.watch sets watched (#1228)', async () => {
    const net = fakeNetwork()
    const messagesA = [1, 2, 3, 4, 5].map((seq) => ({ ...record(seq, 'A'), topic_id: null }))
    const messagesB = [{ ...record(1, 'B'), topic_id: null }]
    const historyGeneration = messagesA[0].history_generation
    net.pages.A = ok({
      history_generation: historyGeneration,
      as_of_seq: 5,
      observed_seq: 5,
      messages: messagesA,
      has_more: false,
    })
    net.pages.B = ok({
      history_generation: historyGeneration,
      as_of_seq: 1,
      observed_seq: 1,
      messages: messagesB,
      has_more: false,
    })
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
    net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('A'), channel('B')] }))
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    try {
      net.socket.onReady()
      await settle()
      net.subscribed('A', 5)
      await settle()
      expect(session.topics.get('A').main.asOfSeq).toBe(5)
      expect(session.topics.get('A').lines).toHaveLength(5)

      // Leave A for B within INACTIVE_CHANNEL_LIMIT so both caches can retain A's data.
      await session.sync.unwatch('A')
      await session.sync.watch('B')
      net.subscribed('B', 1)
      await settle()
      expect(session.sync.get().channels.A?.watched).toBe(false)
      expect(session.sync.get().channels.A?.cursor).toBe(5)
      expect(session.sync.get().channels.A?.messages).toHaveLength(1)

      const historyCallsBeforeReturn = net.history.filter((h) => h.channel === 'A').length
      const chA = syncAdapter(session.sync).channel('A')
      const topicsA = topicsAdapter(session.topics, 'A')

      // Mount A before sync.watch('A') runs so the initial effect sees an unwatched Channel.
      const instance = mount(Timeline, {
        target: host as unknown as Element,
        props: { channel: chA, topics: topicsA, channelId: 'A', selfId: 'me' },
      })
      try {
        flushSync()
        await settle()
        expect(net.history.filter((h) => h.channel === 'A')).toHaveLength(historyCallsBeforeReturn)
        expect(session.topics.get('A').main.asOfSeq).toBeUndefined()
        expect(host.querySelectorAll('article')).toHaveLength(0)

        // Watching A must start the full authorized read even while subscribed is pending.
        await session.sync.watch('A')
        flushSync()
        await settle()

        expect(session.sync.get().channels.A.subscription?.confirmed).toBe(false)
        expect(net.history.filter((h) => h.channel === 'A')).toHaveLength(historyCallsBeforeReturn + 1)
        expect(session.topics.get('A').main.asOfSeq).toBe(5)
        expect(session.topics.get('A').lines.map((l) => (l.kind === 'message' ? l.message.created_seq : -1))).toEqual([1, 2, 3, 4, 5])
        expect(host.querySelectorAll('article')).toHaveLength(5)
      } finally {
        await unmount(instance)
      }
    } finally {
      session.close()
    }
  })

  it('warm switch-back reloads the full main timeline when A’s Topic projection was dropped before Timeline mounts and watch() runs (#1228)', async () => {
    const net = fakeNetwork()
    const messagesA = [1, 2, 3, 4, 5].map((seq) => ({ ...record(seq, 'A'), topic_id: null }))
    const messagesB = [{ ...record(1, 'B'), topic_id: null }]
    const historyGeneration = messagesA[0].history_generation
    net.pages.A = ok({
      history_generation: historyGeneration,
      as_of_seq: 5,
      observed_seq: 5,
      messages: messagesA,
      has_more: false,
    })
    net.pages.B = ok({
      history_generation: historyGeneration,
      as_of_seq: 1,
      observed_seq: 1,
      messages: messagesB,
      has_more: false,
    })
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
    net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('A'), channel('B')] }))
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    try {
      net.socket.onReady()
      await settle()
      net.subscribed('A', 5)
      await settle()
      expect(session.topics.get('A').main.asOfSeq).toBe(5)
      expect(session.topics.get('A').lines).toHaveLength(5)

      // Leave A for B, then drop A's Topic projection while keeping its sync cursor and cached row.
      await session.sync.unwatch('A')
      await session.sync.watch('B')
      net.subscribed('B', 1)
      await settle()
      session.topics.reserveSearch('B', 'main', MAIN_MESSAGE_LIMIT)
      session.topics.reserveSearch(undefined, 'main', 0)
      await settle()
      expect(session.sync.get().channels.A?.watched).toBe(false)
      expect(session.sync.get().channels.A?.cursor).toBe(5)
      expect(session.sync.get().channels.A?.messages).toHaveLength(1)
      expect(session.topics.get('A').main.asOfSeq).toBeUndefined()

      const historyCallsBeforeReturn = net.history.filter((h) => h.channel === 'A').length
      const chA = syncAdapter(session.sync).channel('A')
      const topicsA = topicsAdapter(session.topics, 'A')

      // Mount Timeline for A before sync.watch('A') runs so loadMain() runs before watch() and returns early.
      const instance = mount(Timeline, {
        target: host as unknown as Element,
        props: { channel: chA, topics: topicsA, channelId: 'A', selfId: 'me' },
      })
      try {
        flushSync()
        await settle()
        expect(net.history.filter((h) => h.channel === 'A')).toHaveLength(historyCallsBeforeReturn)
        expect(session.topics.get('A').main.asOfSeq).toBeUndefined()

        // Now sync.watch('A') bumps generation for the dropped projection; Timeline issues exactly one history read and renders all five rows.
        await session.sync.watch('A')
        net.subscribed('A', 5)
        flushSync()
        await settle()

        expect(net.history.filter((h) => h.channel === 'A')).toHaveLength(historyCallsBeforeReturn + 1)
        expect(session.topics.get('A').main.asOfSeq).toBe(5)
        expect(session.topics.get('A').lines.map((l) => (l.kind === 'message' ? l.message.created_seq : -1))).toEqual([1, 2, 3, 4, 5])
        expect(host.querySelectorAll('article')).toHaveLength(5)
      } finally {
        await unmount(instance)
      }
    } finally {
      session.close()
    }
  })
})
