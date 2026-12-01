import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { MAIN_MESSAGE_LIMIT } from './protocol-types'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import type { SearchPresentation } from './search-anchor.svelte'
import { createSession } from './session'
import { syncAdapter } from './sync.svelte'
import { buttonsByText, installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'
import Timeline from './Timeline.svelte'
import TopicView from './TopicView.svelte'
import { topicsAdapter, type TopicsAdapter } from './topics.svelte'
import VirtualRows from './ui/VirtualRows.svelte'
import { unreadAdapter } from './unread.svelte'
import { deferred } from './unread-test-helpers'

const dom = installMiniDom()

describe('Timeline and TopicView controller regressions (#842)', () => {
  it.each(['Timeline', 'TopicView'] as const)(
    '%s does not rerun the visibility effect into unread.visibility(true) on Unread updates while unselected',
    async (view) => {
      const net = fakeNetwork()
      const message = { ...record(1, 'A'), topic_id: view === 'TopicView' ? 'T' : null }
      net.pages.A = ok({
        history_generation: message.history_generation,
        as_of_seq: 1,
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
        loadMain: baseTopics.loadMain,
        loadMainLatest,
        loadTopic: baseTopics.loadTopic,
        loadTopicLatest: baseTopics.loadTopicLatest,
        loadList: baseTopics.loadList,
        loadSummary: baseTopics.loadSummary,
        ensureSummary: baseTopics.ensureSummary,
        retrySummary: baseTopics.retrySummary,
        setMainPinned: baseTopics.setMainPinned,
        setTopicPinned: baseTopics.setTopicPinned,
        releaseTopic: baseTopics.releaseTopic,
      }

      const makeSearch = (latest: () => void): SearchPresentation => {
        const target = { channelId: 'A', topicId: null, messageId: message.id, createdSeq: message.created_seq }
        return {
          target,
          view: {
            target,
            visit: Symbol('search'),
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

        // Resolve loadMainLatest and reopen Search on a tick() chained directly on loadMainLatest.
        // Without an extra async wrapper, Timeline schedules its tick() before ours, so
        // jumpToBottom finishes scrolling before Search reopens.
        const reopened = makeSearch(() => {})
        void loadDeferred.promise.then(() => {
          void tick().then(() => {
            props.search = reopened
            flushSync()
          })
        })
        loadDeferred.resolve(undefined)
        await settle()

        expect(scrollEl.scrollTop).toBe(800)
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
      messages: messagesA,
      has_more: false,
    })
    net.pages.B = ok({
      history_generation: historyGeneration,
      as_of_seq: 1,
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
      messages: messagesA,
      has_more: false,
    })
    net.pages.B = ok({
      history_generation: historyGeneration,
      as_of_seq: 1,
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

  it('re-pins Topics before own-send confirmation so sending while unpinned does not detach a full window (#1274)', async () => {
    const net = fakeNetwork()
    const seeded = Array.from({ length: MAIN_MESSAGE_LIMIT }, (_, i) => ({
      ...record(i + 1, 'A'),
      body: `m${i + 1}`,
      topic_id: null,
    }))
    net.pages.A = ok({
      history_generation: seeded[0].history_generation,
      as_of_seq: MAIN_MESSAGE_LIMIT,
      messages: seeded,
      has_more: false,
    })
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
    net.lists[0].resolve(ok({ history_generation: seeded[0].history_generation, channels: [channel('A')] }))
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
      const baseTopics = topicsAdapter(session.topics, 'A')
      const setMainPinned = vi.fn((pinned: boolean) => baseTopics.setMainPinned(pinned))
      const loadMainLatest = vi.fn(() => baseTopics.loadMainLatest())
      const topics: TopicsAdapter = {
        get state() {
          return baseTopics.state
        },
        loadMain: baseTopics.loadMain,
        loadMainLatest,
        loadTopic: baseTopics.loadTopic,
        loadTopicLatest: baseTopics.loadTopicLatest,
        loadList: baseTopics.loadList,
        loadSummary: baseTopics.loadSummary,
        ensureSummary: baseTopics.ensureSummary,
        retrySummary: baseTopics.retrySummary,
        setMainPinned,
        setTopicPinned: baseTopics.setTopicPinned,
        releaseTopic: baseTopics.releaseTopic,
      }

      const instance = mount(Timeline, {
        target: host as unknown as Element,
        props: { channel: ch, topics, channelId: 'A', selfId: 'me' },
      })
      try {
        flushSync()
        await settle()
        const scrollEl = host.querySelector('.timeline-scroll') as unknown as {
          scrollTop: number
          scrollHeight: number
          clientHeight: number
          dispatchEvent: (event: MiniDomEvent) => boolean
        }
        scrollEl.scrollHeight = 4000
        scrollEl.clientHeight = 600
        scrollEl.scrollTop = 1000
        scrollEl.dispatchEvent(new MiniDomEvent('scroll'))
        flushSync()
        expect(setMainPinned).toHaveBeenLastCalledWith(false)
        setMainPinned.mockClear()

        // Submit while unpinned without firing a native scroll event before confirmation arrives.
        ch.setDraft('窓を越えた送信')
        flushSync()
        const form = host.querySelector('form')!
        form.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
        flushSync()
        await settle()
        expect(setMainPinned).toHaveBeenLastCalledWith(true)

        const sent = net.sends[0]
        const confirmed = {
          ...record(MAIN_MESSAGE_LIMIT + 1, 'A'),
          body: '窓を越えた送信',
          sender: 'me',
          topic_id: null,
          client_message_id: sent.body.client_message_id,
        }
        sent.resolve(ok(confirmed))
        net.event({
          type: 'message',
          seq: confirmed.created_seq,
          kind: 'create',
          message: confirmed,
        })
        await settle()

        expect(session.topics.get('A').main.hasNewer).toBe(false)
        expect(loadMainLatest).not.toHaveBeenCalled()
        expect(session.topics.get('A').lines.at(-1)).toMatchObject({
          kind: 'message',
          message: { id: confirmed.id },
        })
      } finally {
        await unmount(instance)
      }
    } finally {
      session.close()
    }
  })

  it('does not re-pin or yank scroll to bottom when the HTTP send response resolves after WS confirmation and user scroll-up (#1274)', async () => {
    const net = fakeNetwork()
    const seeded = Array.from({ length: 5 }, (_, i) => ({
      ...record(i + 1, 'A'),
      body: `m${i + 1}`,
      topic_id: null,
    }))
    net.pages.A = ok({
      history_generation: seeded[0].history_generation,
      as_of_seq: 5,
      messages: seeded,
      has_more: false,
    })
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
    net.lists[0].resolve(ok({ history_generation: seeded[0].history_generation, channels: [channel('A')] }))
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    try {
      net.socket.onReady()
      await settle()
      await session.sync.watch('A')
      net.subscribed('A', 5)
      await settle()

      const ch = syncAdapter(session.sync).channel('A')
      const baseTopics = topicsAdapter(session.topics, 'A')
      const setMainPinned = vi.fn((pinned: boolean) => baseTopics.setMainPinned(pinned))
      const topics: TopicsAdapter = {
        get state() {
          return baseTopics.state
        },
        loadMain: baseTopics.loadMain,
        loadMainLatest: baseTopics.loadMainLatest,
        loadTopic: baseTopics.loadTopic,
        loadTopicLatest: baseTopics.loadTopicLatest,
        loadList: baseTopics.loadList,
        loadSummary: baseTopics.loadSummary,
        ensureSummary: baseTopics.ensureSummary,
        retrySummary: baseTopics.retrySummary,
        setMainPinned,
        setTopicPinned: baseTopics.setTopicPinned,
        releaseTopic: baseTopics.releaseTopic,
      }

      const instance = mount(Timeline, {
        target: host as unknown as Element,
        props: { channel: ch, topics, channelId: 'A', selfId: 'me' },
      })
      try {
        flushSync()
        await settle()
        const scrollEl = host.querySelector('.timeline-scroll') as unknown as {
          scrollTop: number
          scrollHeight: number
          clientHeight: number
          dispatchEvent: (event: MiniDomEvent) => boolean
        }
        scrollEl.scrollHeight = 4000
        scrollEl.clientHeight = 600
        scrollEl.scrollTop = 3400

        ch.setDraft('窓を越えた送信')
        flushSync()
        const form = host.querySelector('form')!
        form.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
        flushSync()
        await settle()

        // WebSocket confirms the send before the HTTP 201 response returns.
        const sent = net.sends[0]
        const confirmed = {
          ...record(6, 'A'),
          body: '窓を越えた送信',
          sender: 'me',
          topic_id: null,
          client_message_id: sent.body.client_message_id,
        }
        net.event({
          type: 'message',
          seq: confirmed.created_seq,
          kind: 'create',
          message: confirmed,
        })
        await settle()

        // User scrolls up to read earlier messages while the HTTP POST response is still in flight.
        scrollEl.scrollTop = 1000
        scrollEl.dispatchEvent(new MiniDomEvent('scroll'))
        flushSync()
        expect(setMainPinned).toHaveBeenLastCalledWith(false)

        // When the HTTP POST response finally arrives, scroll must stay where the user put it.
        sent.resolve(ok(confirmed))
        await settle()
        expect(scrollEl.scrollTop).toBe(1000)
        expect(setMainPinned).toHaveBeenLastCalledWith(false)
      } finally {
        await unmount(instance)
      }
    } finally {
      session.close()
    }
  })

  it('does not abandon entry positioning or leave Search when a send is refused with 413 (#1274)', async () => {
    const net = fakeNetwork()
    const historyGeneration = record(1, 'A').history_generation
    const messages = [
      { ...record(1, 'A'), sender: 'other', body: 'read' },
      { ...record(2, 'A'), sender: 'other', body: 'first unread' },
    ]
    net.pages.A = ok({
      history_generation: historyGeneration,
      as_of_seq: 2,
      messages,
      has_more: false,
    })
    net.timelines.A = ok({
      history_generation: historyGeneration,
      as_of_seq: 2,
      items: messages.map((message) => ({ kind: 'message' as const, message })),
      has_more: false,
    })
    const unreadRow = {
      ...channel('A'),
      history_generation: historyGeneration,
      as_of_seq: 2,
      read_seq: 1,
      unread_count: 1,
      main_unread_count: 1,
      mention_unread_count: 0,
      main_mention_unread_count: 0,
    }
    net.unreadChannels.A = unreadRow
    const boundaryGate = deferred<typeof net.unreadListResult>()
    net.unreadListResult = boundaryGate.promise as unknown as typeof net.unreadListResult
    const session = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...net.options('me'),
    })
    net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('A')] }))
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    try {
      net.socket.onReady()
      await settle()
      await session.sync.watch('A')
      net.subscribed('A', 2)
      await settle()

      const ch = syncAdapter(session.sync).channel('A')
      const topics = topicsAdapter(session.topics, 'A')
      const unread = unreadAdapter(session.unread, 'A')
      let positioningState = false
      const props = $state({
        channel: ch,
        topics,
        unread,
        channelId: 'A',
        selfId: 'me',
        search: undefined as SearchPresentation | undefined,
        onpositioningchange: (p: boolean) => { positioningState = p },
      })
      const instance = mount(Timeline, { target: host as unknown as Element, props })
      try {
        flushSync()
        await settle()
        expect(positioningState).toBe(true)

        // Submit while positioning, then refuse with HTTP 413.
        ch.setDraft('大きすぎる送信')
        flushSync()
        host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
        flushSync()
        await settle()
        const refusedPos = net.sends[0]
        refusedPos.resolve({ ok: false, kind: 'http', status: 413, error: 'payload_too_large' })
        await settle()
        flushSync()

        // Positioning must stay active on a definite refusal; releasing the boundary still shows the Unread marker.
        expect(positioningState).toBe(true)
        boundaryGate.resolve(ok({
          history_generation: historyGeneration,
          channels: [unreadRow],
        }))
        await settle()
        await settle()
        flushSync()
        expect(positioningState).toBe(false)
        expect(host.querySelector('[data-read-marker="true"]')).not.toBeNull()

        // Now enter Search mode, submit, and refuse with 413: Search must stay active.
        const latestSpy = vi.fn(() => { props.search = undefined })
        const target = { channelId: 'A', topicId: null, messageId: messages[0].id, createdSeq: messages[0].created_seq }
        props.search = {
          target,
          view: {
            target,
            visit: Symbol('search'),
            status: 'ready',
            lines: [{ kind: 'message', message: messages[0] }],
            messages: [messages[0]],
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
          latest: latestSpy,
        }
        flushSync()
        await settle()

        ch.setDraft('検索中の拒否送信')
        flushSync()
        host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
        flushSync()
        await settle()
        expect(latestSpy).not.toHaveBeenCalled()
        const refusedSearch = net.sends[1]
        refusedSearch.resolve({ ok: false, kind: 'http', status: 413, error: 'payload_too_large' })
        await settle()
        flushSync()
        expect(latestSpy).not.toHaveBeenCalled()
        expect(props.search).toBeDefined()

        // A confirmed send in Search leaves Search once C5 settles it.
        ch.setDraft('検索中の確定送信')
        flushSync()
        host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
        flushSync()
        await settle()
        expect(latestSpy).not.toHaveBeenCalled()
        const acceptedSearch = net.sends[2]
        acceptedSearch.resolve(ok({
          ...record(3, 'A'),
          sender: 'me',
          body: '検索中の確定送信',
          client_message_id: acceptedSearch.body.client_message_id,
        }))
        await settle()
        flushSync()
        expect(latestSpy).toHaveBeenCalledTimes(1)
        expect(props.search).toBeUndefined()
      } finally {
        await unmount(instance)
      }
    } finally {
      session.close()
    }
  })

  it('does not yank scroll back to bottom when the user scrolls up while Timeline has a pending scroll_bottom before tick() (#1274)', async () => {
    const net = fakeNetwork()
    const seeded = Array.from({ length: 5 }, (_, i) => ({
      ...record(i + 1, 'A'),
      body: `m${i + 1}`,
      topic_id: null,
    }))
    net.pages.A = ok({
      history_generation: seeded[0].history_generation,
      as_of_seq: 5,
      messages: seeded,
      has_more: false,
    })
    const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
    net.lists[0].resolve(ok({ history_generation: seeded[0].history_generation, channels: [channel('A')] }))
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    try {
      net.socket.onReady()
      await settle()
      await session.sync.watch('A')
      net.subscribed('A', 5)
      await settle()

      const ch = syncAdapter(session.sync).channel('A')
      const baseTopics = topicsAdapter(session.topics, 'A')
      const setMainPinned = vi.fn((pinned: boolean) => baseTopics.setMainPinned(pinned))
      const topics: TopicsAdapter = {
        get state() {
          return baseTopics.state
        },
        loadMain: baseTopics.loadMain,
        loadMainLatest: baseTopics.loadMainLatest,
        loadTopic: baseTopics.loadTopic,
        loadTopicLatest: baseTopics.loadTopicLatest,
        loadList: baseTopics.loadList,
        loadSummary: baseTopics.loadSummary,
        ensureSummary: baseTopics.ensureSummary,
        retrySummary: baseTopics.retrySummary,
        setMainPinned,
        setTopicPinned: baseTopics.setTopicPinned,
        releaseTopic: baseTopics.releaseTopic,
      }

      const instance = mount(Timeline, {
        target: host as unknown as Element,
        props: { channel: ch, topics, channelId: 'A', selfId: 'me' },
      })
      try {
        flushSync()
        await settle()
        const scrollEl = host.querySelector('.timeline-scroll') as unknown as {
          scrollTop: number
          scrollHeight: number
          clientHeight: number
          dispatchEvent: (event: MiniDomEvent) => boolean
        }
        scrollEl.scrollHeight = 4000
        scrollEl.clientHeight = 600
        scrollEl.scrollTop = 3400

        // Live arrival while pinned queues Timeline's deferred `scroll_bottom` in tick().
        net.event({
          type: 'message',
          seq: 6,
          kind: 'create',
          message: { ...record(6, 'A'), sender: 'other', body: 'live arrival', topic_id: null },
        })
        flushSync()

        // User scrolls up BEFORE tick() flushes Timeline's pending scroll_bottom.
        scrollEl.scrollTop = 1000
        scrollEl.dispatchEvent(new MiniDomEvent('scroll'))
        flushSync()

        await tick()
        await settle()
        expect(scrollEl.scrollTop).toBe(1000)
        expect(setMainPinned).toHaveBeenLastCalledWith(false)
      } finally {
        await unmount(instance)
      }
    } finally {
      session.close()
    }
  })

  it('VirtualRows does not yank scrollTop to scrollHeight when followBottom turns false before its deferred tick() runs (#1274)', async () => {
    const rawContainer = dom.doc.createElement('div')
    const container = rawContainer as unknown as HTMLElement & {
      scrollTop: number
      scrollHeight: number
      clientHeight: number
    }
    container.scrollHeight = 4000
    container.clientHeight = 600
    container.scrollTop = 3400
    dom.doc.body.appendChild(rawContainer)

    type RowItem = { id: string }
    const props = $state({
      items: [{ id: 'm1' }, { id: 'm2' }] as RowItem[],
      followBottom: true,
    })
    const rowSnippet = createRawSnippet<[unknown, number]>((item) => ({
      render: () => `<span>${(item() as RowItem).id}</span>`,
    }))
    const pendingSnippet = createRawSnippet<[unknown]>((item) => ({
      render: () => `<span>${(item() as RowItem).id}</span>`,
    }))

    const instance = mount(VirtualRows, {
      target: rawContainer as unknown as Element,
      props: {
        get items() { return props.items },
        rowId: (item: unknown) => (item as RowItem).id,
        pendingItems: [] as RowItem[],
        pendingId: (item: unknown) => (item as RowItem).id,
        pendingStatus: () => 'sending',
        container,
        label: 'メッセージ一覧',
        get followBottom() { return props.followBottom },
        children: rowSnippet,
        pendingRow: pendingSnippet,
      },
    })
    try {
      flushSync()
      await tick()

      // Appending a row while followBottom is true queues VirtualRows's laidOut tick().
      props.items = [...props.items, { id: 'm3' }]
      flushSync()

      // Before tick() runs, user scrolls up and followBottom becomes false.
      props.followBottom = false
      container.scrollTop = 1000
      flushSync()

      await tick()
      expect(container.scrollTop).toBe(1000)
    } finally {
      await unmount(instance)
      container.remove()
    }
  })

  it.each(['Timeline', 'TopicView'] as const)(
    '%s does not exit a later Search visit when a send from an earlier Search visit confirms (#1274)',
    async (view) => {
      const net = fakeNetwork()
      const topicId = view === 'TopicView' ? 'T' : null
      const msg = { ...record(1, 'A'), topic_id: topicId }
      const historyGeneration = msg.history_generation
      net.pages.A = ok({
        history_generation: historyGeneration,
        as_of_seq: 1,
        messages: [msg],
        has_more: false,
      })
      const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
      net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('A')] }))
      const host = dom.doc.createElement('div')
      dom.doc.body.appendChild(host)
      try {
        net.socket.onReady()
        await settle()
        await session.sync.watch('A')
        net.subscribed('A', 1)
        await settle()

        const ch = syncAdapter(session.sync).channel('A')
        const topics = topicsAdapter(session.topics, 'A')
        const makeSearch = (visit: symbol, latest: () => void): SearchPresentation => {
          const target = { channelId: 'A', topicId, messageId: msg.id, createdSeq: msg.created_seq }
          return {
            target,
            view: {
              target,
              visit,
              status: 'ready',
              lines: [{ kind: 'message', message: msg }],
              messages: [msg],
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

        const visit1 = Symbol('search-1')
        const visit2 = Symbol('search-2')
        const latest1 = vi.fn()
        const latest2 = vi.fn()
        const props = $state({
          search: makeSearch(visit1, latest1) as SearchPresentation | undefined,
        })

        const instance =
          view === 'Timeline'
            ? mount(Timeline, {
                target: host as unknown as Element,
                props: {
                  channel: ch,
                  topics,
                  channelId: 'A',
                  selfId: 'me',
                  get search() {
                    return props.search
                  },
                },
              })
            : mount(TopicView, {
                target: host as unknown as Element,
                props: {
                  channel: ch,
                  topics,
                  channelId: 'A',
                  topicId: 'T',
                  topicName: 'トピックA',
                  selfId: 'me',
                  get search() {
                    return props.search
                  },
                },
              })
        try {
          flushSync()
          await settle()

          // Submit a message during Search visit 1.
          if (view === 'Timeline') {
            ch.setDraft('visit 1 send')
          } else {
            ch.topic('T').setDraft('visit 1 send')
          }
          flushSync()
          host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
          flushSync()
          await settle()
          const sent = net.sends[0]
          expect(sent).toBeDefined()

          // Reuse the same component for a new Search visit 2 before visit 1's send confirms.
          props.search = makeSearch(visit2, latest2)
          flushSync()
          await settle()

          // Confirm visit 1's send: it must NOT exit Search visit 2.
          sent.resolve(ok({
            ...record(2, 'A'),
            sender: 'me',
            topic_id: topicId,
            body: 'visit 1 send',
            client_message_id: sent.body.client_message_id,
          }))
          await settle()
          flushSync()

          expect(latest1).not.toHaveBeenCalled()
          expect(latest2).not.toHaveBeenCalled()
          expect(props.search?.view?.visit).toBe(visit2)
        } finally {
          await unmount(instance)
        }
      } finally {
        session.close()
      }
    },
  )
})
