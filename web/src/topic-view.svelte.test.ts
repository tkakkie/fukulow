import { flushSync, mount, tick, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import type { MessagePage } from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { createSession } from './session'
import { syncAdapter } from './sync.svelte'
import TopicView from './TopicView.svelte'
import { topicsAdapter } from './topics.svelte'
import { windowClient } from './message-window-test-helpers'
import { msg, summary } from './topic-test-helpers'
import { buttonsByText, installMiniDom, MiniDomEvent, queryAll } from './svelte-dom-test-helpers'
import { deferred } from './unread-test-helpers'
import { HISTORY_GENERATION } from './topic-workspace-test-helpers'

const dom = installMiniDom()

describe('Topic summary lines, TopicList and TopicView states', () => {
  it('TopicView handles an active summary evicted by 400 newer main Messages without rejection or a render loop', async () => {
    vi.useFakeTimers()
    const c = windowClient(), report = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await c.boot()
      for (let page = 0; page < 7; page++) await c.topics.loadMain('A')
      c.options.listTopicMessages = async () => ok({ history_generation: HISTORY_GENERATION, as_of_seq: ([msg(1, 'T')]).at(-1)?.created_seq ?? 0, observed_seq: ([msg(1, 'T')]).at(-1)?.created_seq ?? 0, messages: [msg(1, 'T')], has_more: false })
      const getSummary = vi.fn(async () => ok({ history_generation: HISTORY_GENERATION, as_of_seq: 1000, observed_seq: 1000, topic: summary('T', 1, 1) }))
      c.options.getTopicSummary = getSummary
      const host = dom.doc.createElement('div'); dom.doc.body.appendChild(host)
      const instance = mount(TopicView, { target: host as unknown as Element, props: {
        channel: syncAdapter(c.sync).channel('A'), topics: topicsAdapter(c.topics, 'A'),
        channelId: 'A', topicId: 'T', topicName: 'Topic T',
      } })
      try {
        await settle(); await settle()
        await vi.advanceTimersByTimeAsync(60_000); await settle()
        expect(getSummary).toHaveBeenCalledTimes(1)
        expect(report).not.toHaveBeenCalled()
        expect(c.topics.get('A').lines).toHaveLength(400)
        expect(c.topics.get('A').topic('T').messages).toEqual([msg(1, 'T')])
        expect(host.querySelector('[data-message-id="id1"]')).not.toBeNull()
        expect(c.sync.get().channels.A.cursor).toBe(1000)
      } finally { await unmount(instance) }
    } finally { await c.close(); report.mockRestore() }
  })

  it.each([403, 404])('Topic history %s shows Channel denial and keeps the Topic draft', async status => {
    const net = fakeNetwork()
    const raw = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: ([{ ...record(10), topic_id: 'T' }]).at(-1)?.created_seq ?? 0, observed_seq: ([{ ...record(10), topic_id: 'T' }]).at(-1)?.created_seq ?? 0, messages: [{ ...record(10), topic_id: 'T' }], has_more: false })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A')] }))
    await settle(); net.subscribed('A', 10); await settle()
    const ch = syncAdapter(raw.sync).channel('A')
    ch.topic('T').setDraft('失わないトピック下書き')
    net.topicMessages['A:T'] = { ok: false, kind: 'http', status, error: 'channel_not_found' }
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(TopicView, { target: host as unknown as Element,
      props: { channel: ch, topics: topicsAdapter(raw.topics, 'A'), channelId: 'A', topicId: 'T', topicName: 'Topic T', ongoToChannelList: vi.fn() } })
    await settle()
    expect(host.textContent).toContain('このチャンネルは利用できません。')
    expect(buttonsByText(host, '再試行')).toHaveLength(0)
    expect(buttonsByText(host, 'チャンネル一覧へ')).toHaveLength(1)
    const textarea = queryAll(host, 'textarea')[0]
    expect(textarea.disabled).toBe(true)
    expect(textarea.value).toBe('失わないトピック下書き')
    expect(await ch.topic('T').submit('Topic T')).toBe(false)
    expect(net.sends).toHaveLength(0)
    await unmount(instance); raw.close()
  })

  it('confirms before replacing a non-empty Topic Composer draft on send refused (置き換える / キャンセル)', async () => {
    const net = fakeNetwork()
    const raw = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options('me') })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    net.topicMessages['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false })
    net.topicSummaries['A:T'] = ok({
      history_generation: HISTORY_GENERATION,
      as_of_seq: 0,
      observed_seq: 0,
      topic: summary('T', 0, 0),
    })
    await vi.waitFor(() =>
      expect(net.socket.sent.some((m) => m.type === 'subscribe' && m.channel_id === 'A')).toBe(true),
    )
    net.subscribed('A', 0)
    await vi.waitFor(() => expect(raw.sync.get().channels.A?.state).toBe('ready'))

    const ch = syncAdapter(raw.sync).channel('A')
    const tp = topicsAdapter(raw.topics, 'A')
    const tc = ch.topic('T')

    tc.setDraft('拒否されたトピック本文')
    const refused = tc.submit('Topic T')
    await vi.waitFor(() => expect(net.sends).toHaveLength(1))
    net.sends[0].resolve({ ok: false, kind: 'http', status: 400, error: 'invalid_input' })
    await refused
    flushSync()
    await tick()

    tc.setDraft('入力途中のトピック下書き')
    flushSync()
    await tick()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: ch,
        topics: tp,
        channelId: 'A',
        topicId: 'T',
        topicName: 'Topic T',
        selfId: 'me',
      },
    })
    try {
      flushSync()
      await tick()
      await vi.waitFor(() => expect(buttonsByText(host, '編集して送り直す')).toHaveLength(1))
      flushSync()

      const textarea = host.querySelector('textarea')!
      expect(textarea.value).toBe('入力途中のトピック下書き')
      expect(host.querySelector('dialog:modal')).toBeNull()

      // 1. Clicking 編集して送り直す with a non-empty draft opens the replace dialog without mutating draft or pending
      buttonsByText(host, '編集して送り直す')[0].click()
      flushSync()
      await tick()

      const dialog = host.querySelector('dialog:modal')
      expect(dialog).not.toBeNull()
      expect(dialog!.getAttribute('aria-label')).toBe('入力中の下書きを置き換えますか？')
      expect(buttonsByText(dialog!, '置き換える')).toHaveLength(1)
      expect(buttonsByText(dialog!, 'キャンセル')).toHaveLength(1)
      expect(tc.composer.draft).toBe('入力途中のトピック下書き')
      expect(ch.timeline.pending).toHaveLength(1)

      // 2. Clicking キャンセル closes the dialog and keeps both the original draft and the failed send
      buttonsByText(dialog!, 'キャンセル')[0].click()
      flushSync()
      await tick()
      flushSync()

      expect(host.querySelector('dialog:modal')).toBeNull()
      expect(tc.composer.draft).toBe('入力途中のトピック下書き')
      expect(textarea.value).toBe('入力途中のトピック下書き')
      expect(ch.timeline.pending).toHaveLength(1)
      expect(buttonsByText(host, '編集して送り直す')).toHaveLength(1)

      // 3. Reopen and click 置き換える: replaces the draft, removes the failed send, and returns focus to Composer
      buttonsByText(host, '編集して送り直す')[0].click()
      flushSync()
      const reopened = host.querySelector('dialog:modal')!
      buttonsByText(reopened, '置き換える')[0].click()
      flushSync()
      await tick()
      flushSync()

      expect(host.querySelector('dialog:modal')).toBeNull()
      expect(tc.composer.draft).toBe('拒否されたトピック本文')
      expect(textarea.value).toBe('拒否されたトピック本文')
      expect(ch.timeline.pending).toHaveLength(0)
      expect(buttonsByText(host, '編集して送り直す')).toHaveLength(0)
      expect(dom.doc.activeElement).toBe(textarea)

      // 4. Empty Topic Composer draft restores immediately without confirmation and focuses Composer
      tc.setDraft('二度目の拒否トピック本文')
      const secondRefused = tc.submit('Topic T')
      await vi.waitFor(() => expect(net.sends).toHaveLength(2))
      net.sends[1].resolve({ ok: false, kind: 'http', status: 400, error: 'invalid_input' })
      await secondRefused
      flushSync()
      await tick()
      flushSync()
      expect(textarea.value).toBe('')

      buttonsByText(host, '編集して送り直す')[0].click()
      flushSync()
      await tick()
      flushSync()

      expect(host.querySelector('dialog:modal')).toBeNull()
      expect(tc.composer.draft).toBe('二度目の拒否トピック本文')
      expect(textarea.value).toBe('二度目の拒否トピック本文')
      expect(dom.doc.activeElement).toBe(textarea)
    } finally {
      await unmount(instance)
      raw.close()
    }
  })

  it('keeps TopicView in loading skeleton until initial topic history finishes even when sync already holds the latest Message (#1253)', async () => {
    const net = fakeNetwork()
    const t1 = { ...record(1, 'A'), topic_id: 'T', body: 'トピック1件目' }
    const t2 = { ...record(2, 'A'), topic_id: 'T', body: 'トピック2件目' }
    const t3 = { ...record(3, 'A'), topic_id: 'T', body: 'トピック3件目' }
    // Sync already holds t3 (as after main timeline bootstrap settles topic_summary.latest_message).
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t3], has_more: false })
    net.topicSummaries['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, topic: summary('T', 3, 3) })
    const topicPage = deferred<ReturnType<typeof ok<MessagePage>>>()
    const opts = net.options('me')
    const raw = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...opts,
      topicsApi: {
        ...opts.topicsApi!,
        listTopicMessages: () => topicPage.promise,
      },
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 3)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: syncAdapter(raw.sync).channel('A'),
        topics: topicsAdapter(raw.topics, 'A'),
        channelId: 'A',
        topicId: 'T',
        topicName: 'キーボード検証',
        selfId: 'me',
      },
    })
    try {
      await settle()
      // Initial topic history is still in flight: do not expose the partial [t3] list as ready.
      expect(host.querySelector('[aria-label="トピックを読み込み中"]')).not.toBeNull()
      expect(host.querySelector(`[data-message-id="${t3.id}"]`)).toBeNull()

      topicPage.resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      flushSync()

      expect(host.querySelector('[aria-label="トピックを読み込み中"]')).toBeNull()
      const rowT2 = host.querySelector(`[data-message-id="${t2.id}"] .ui-message-row`)!
      const rowT3 = host.querySelector(`[data-message-id="${t3.id}"] .ui-message-row`)!
      expect(rowT2).not.toBeNull()
      expect(rowT3).not.toBeNull()
      expect(rowT3.getAttribute('tabindex')).toBe('0')

      const composer = host.querySelector('textarea')!
      composer.focus()
      const up1 = new MiniDomEvent('keydown', { bubbles: true, cancelable: true })
      up1.key = 'ArrowUp'
      composer.dispatchEvent(up1)
      await settle()
      expect(dom.doc.activeElement).toBe(rowT3)

      const up2 = new MiniDomEvent('keydown', { bubbles: true, cancelable: true })
      up2.key = 'ArrowUp'
      rowT3.dispatchEvent(up2)
      await settle()
      expect(dom.doc.activeElement).toBe(rowT2)
    } finally {
      await unmount(instance)
      raw.close()
    }
  })

  it('keeps focus on a mounted Message row when older rows are prepended into VirtualRows (#1253)', async () => {
    const net = fakeNetwork()
    const t1 = { ...record(1, 'A'), topic_id: 'T', body: 'トピック1件目' }
    const t2 = { ...record(2, 'A'), topic_id: 'T', body: 'トピック2件目' }
    const t3 = { ...record(3, 'A'), topic_id: 'T', body: 'トピック3件目' }
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [], has_more: false })
    net.topicSummaries['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, topic: summary('T', 3, 3) })
    let calls = 0
    const opts = net.options('me')
    const raw = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...opts,
      topicsApi: {
        ...opts.topicsApi!,
        listTopicMessages: async () => {
          calls++
          if (calls === 1) {
            return ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t3], has_more: true })
          }
          return ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2], has_more: false })
        },
      },
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 3)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const tp = topicsAdapter(raw.topics, 'A')
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: syncAdapter(raw.sync).channel('A'),
        topics: tp,
        channelId: 'A',
        topicId: 'T',
        topicName: 'キーボード検証',
        selfId: 'me',
      },
    })
    try {
      await settle()
      flushSync()

      const rowT3 = host.querySelector(`[data-message-id="${t3.id}"] .ui-message-row`)!
      expect(rowT3).not.toBeNull()
      rowT3.focus()
      expect(dom.doc.activeElement).toBe(rowT3)

      // Prepending [t1, t2] before [t3] must update VirtualRows range before DOM diffing so t3 is not transiently unmounted.
      await tp.loadTopic('T')
      await settle()
      flushSync()

      expect(host.querySelector(`[data-message-id="${t1.id}"] .ui-message-row`)).not.toBeNull()
      expect(host.querySelector(`[data-message-id="${t2.id}"] .ui-message-row`)).not.toBeNull()
      expect(host.querySelector(`[data-message-id="${t3.id}"] .ui-message-row`)).toBe(rowT3)
      expect(dom.doc.activeElement).toBe(rowT3)
    } finally {
      await unmount(instance)
      raw.close()
    }
  })

  it('retries initial Topic history when sync retires Message version evidence mid-read (#1253)', async () => {
    const net = fakeNetwork()
    const t1 = { ...record(1, 'A'), topic_id: 'T', body: 'トピック1件目' }
    const t2 = { ...record(2, 'A'), topic_id: 'T', body: 'トピック2件目' }
    const t3 = { ...record(3, 'A'), topic_id: 'T', body: 'トピック3件目' }
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t3], has_more: false })
    net.topicSummaries['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, topic: summary('T', 3, 3) })
    const firstRead = deferred<ReturnType<typeof ok<MessagePage>>>()
    let calls = 0
    const opts = net.options('me')
    const raw = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...opts,
      topicsApi: {
        ...opts.topicsApi!,
        listTopicMessages: () => {
          calls++
          if (calls === 1) return firstRead.promise
          return Promise.resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
        },
      },
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 3)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: syncAdapter(raw.sync).channel('A'),
        topics: topicsAdapter(raw.topics, 'A'),
        channelId: 'A',
        topicId: 'T',
        topicName: 'キーボード検証',
        selfId: 'me',
      },
    })
    try {
      await settle()
      expect(calls).toBe(1)
      expect(host.querySelector('.ui-skeleton')).not.toBeNull()

      // Retire version evidence while the first Topic history read is in flight.
      const beforeEpoch = raw.sync.get().channels.A.versionEpoch
      await raw.sync.settleHistory('A', Array.from({ length: 1501 }, (_, i) => ({
        ...msg(100 + i, null), version: 10_000 + i,
      })))
      expect(raw.sync.get().channels.A.versionEpoch).toBeGreaterThan(beforeEpoch)

      firstRead.resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      flushSync()

      // Invalidated initial read must be retried automatically rather than stalling on the skeleton.
      expect(calls).toBe(2)
      expect(raw.topics.get('A').topic('T').initialized).toBe(true)
      expect(host.querySelector('.ui-skeleton')).toBeNull()
      expect(host.querySelector(`[data-message-id="${t1.id}"] .ui-message-row`)).not.toBeNull()
      expect(host.querySelector(`[data-message-id="${t3.id}"] .ui-message-row`)).not.toBeNull()
    } finally {
      await unmount(instance)
      raw.close()
    }
  })

  it('serializes invalidated initial Topic reads under repeated version-evidence churn and initializes after a clean response (#1253)', async () => {
    const net = fakeNetwork()
    const t1 = { ...record(1, 'A'), topic_id: 'T', body: 'トピック1件目' }
    const t2 = { ...record(2, 'A'), topic_id: 'T', body: 'トピック2件目' }
    const t3 = { ...record(3, 'A'), topic_id: 'T', body: 'トピック3件目' }
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t3], has_more: false })
    net.topicSummaries['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, topic: summary('T', 3, 3) })
    type TopicPageResult = ReturnType<typeof ok<MessagePage>>
    const requests: ReturnType<typeof deferred<TopicPageResult>>[] = []
    let inFlight = 0
    let maxInFlight = 0
    const opts = net.options('me')
    const raw = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...opts,
      topicsApi: {
        ...opts.topicsApi!,
        listTopicMessages: () => {
          const d = deferred<TopicPageResult>()
          requests.push(d)
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          return d.promise.finally(() => { inFlight-- })
        },
      },
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 3)
    await settle()

    let churnSeq = 100
    const retireEvidence = async () => {
      const beforeEpoch = raw.sync.get().channels.A.versionEpoch
      const start = churnSeq
      churnSeq += 1501
      await raw.sync.settleHistory('A', Array.from({ length: 1501 }, (_, i) => ({
        ...msg(start + i, null), version: 10_000 + start + i,
      })))
      expect(raw.sync.get().channels.A.versionEpoch).toBeGreaterThan(beforeEpoch)
    }

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: syncAdapter(raw.sync).channel('A'),
        topics: topicsAdapter(raw.topics, 'A'),
        channelId: 'A',
        topicId: 'T',
        topicName: 'キーボード検証',
        selfId: 'me',
      },
    })
    try {
      await settle()
      expect(requests).toHaveLength(1)
      expect(maxInFlight).toBe(1)

      // Multiple version-epoch advances while the first read is still in flight must not stack concurrent requests.
      await retireEvidence()
      await retireEvidence()
      await retireEvidence()
      await settle()
      expect(requests).toHaveLength(1)
      expect(maxInFlight).toBe(1)

      // Release the invalidated first read: exactly one replacement read starts.
      requests[0].resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      expect(requests).toHaveLength(2)
      expect(maxInFlight).toBe(1)

      // Invalidate the second read while held, then release it.
      await retireEvidence()
      await settle()
      expect(requests).toHaveLength(2)
      requests[1].resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      expect(requests).toHaveLength(3)
      expect(maxInFlight).toBe(1)

      // Clean third response initializes the Topic window.
      requests[2].resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      flushSync()

      expect(maxInFlight).toBe(1)
      expect(raw.topics.get('A').topic('T').initialized).toBe(true)
      expect(raw.topics.get('A').topic('T').error).toBe(false)
      expect(host.querySelector('.ui-skeleton')).toBeNull()
      expect(host.querySelector(`[data-message-id="${t1.id}"] .ui-message-row`)).not.toBeNull()
      expect(host.querySelector(`[data-message-id="${t3.id}"] .ui-message-row`)).not.toBeNull()
    } finally {
      await unmount(instance)
      raw.close()
    }
  })

  it('ends in a retryable error when initial Topic read invalidation churn exceeds the cap, and manual retry succeeds (#1253)', async () => {
    const net = fakeNetwork()
    const t1 = { ...record(1, 'A'), topic_id: 'T', body: 'トピック1件目' }
    const t2 = { ...record(2, 'A'), topic_id: 'T', body: 'トピック2件目' }
    const t3 = { ...record(3, 'A'), topic_id: 'T', body: 'トピック3件目' }
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t3], has_more: false })
    net.topicSummaries['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, topic: summary('T', 3, 3) })
    type TopicPageResult = ReturnType<typeof ok<MessagePage>>
    const requests: ReturnType<typeof deferred<TopicPageResult>>[] = []
    let inFlight = 0
    let maxInFlight = 0
    const opts = net.options('me')
    const raw = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...opts,
      topicsApi: {
        ...opts.topicsApi!,
        listTopicMessages: () => {
          const d = deferred<TopicPageResult>()
          requests.push(d)
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          return d.promise.finally(() => { inFlight-- })
        },
      },
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 3)
    await settle()

    let churnSeq = 100
    const retireEvidence = async () => {
      const beforeEpoch = raw.sync.get().channels.A.versionEpoch
      const start = churnSeq
      churnSeq += 1501
      await raw.sync.settleHistory('A', Array.from({ length: 1501 }, (_, i) => ({
        ...msg(start + i, null), version: 10_000 + start + i,
      })))
      expect(raw.sync.get().channels.A.versionEpoch).toBeGreaterThan(beforeEpoch)
    }

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: syncAdapter(raw.sync).channel('A'),
        topics: topicsAdapter(raw.topics, 'A'),
        channelId: 'A',
        topicId: 'T',
        topicName: 'キーボード検証',
        selfId: 'me',
      },
    })
    try {
      await settle()
      expect(requests).toHaveLength(1)

      // Invalidate the initial read and each automatic retry until the cap (3 retries = 4 total attempts) is exceeded.
      for (let attempt = 0; attempt < 4; attempt++) {
        await retireEvidence()
        requests[attempt].resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
        await settle()
        flushSync()
      }

      expect(requests).toHaveLength(4)
      expect(maxInFlight).toBe(1)
      expect(raw.topics.get('A').topic('T').initialized).toBe(false)
      expect(raw.topics.get('A').topic('T').loading).toBe(false)
      expect(raw.topics.get('A').topic('T').error).toBe(true)
      expect(host.querySelector('.ui-skeleton')).toBeNull()
      const retryButtons = buttonsByText(host, '再試行')
      expect(retryButtons).toHaveLength(1)

      // Manual retry starts a fresh read and succeeds cleanly.
      retryButtons[0].click()
      flushSync()
      await settle()
      expect(requests).toHaveLength(5)
      expect(maxInFlight).toBe(1)

      requests[4].resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      flushSync()

      expect(raw.topics.get('A').topic('T').initialized).toBe(true)
      expect(raw.topics.get('A').topic('T').error).toBe(false)
      expect(buttonsByText(host, '再試行')).toHaveLength(0)
      expect(host.querySelector(`[data-message-id="${t1.id}"] .ui-message-row`)).not.toBeNull()
      expect(host.querySelector(`[data-message-id="${t3.id}"] .ui-message-row`)).not.toBeNull()
    } finally {
      await unmount(instance)
      raw.close()
    }
  })

  it('does not auto-retry an invalidated initial Topic read that ended by deadline while still pending, and manual retry succeeds (#1253)', async () => {
    vi.useFakeTimers()
    const net = fakeNetwork()
    const t1 = { ...record(1, 'A'), topic_id: 'T', body: 'トピック1件目' }
    const t2 = { ...record(2, 'A'), topic_id: 'T', body: 'トピック2件目' }
    const t3 = { ...record(3, 'A'), topic_id: 'T', body: 'トピック3件目' }
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t3], has_more: false })
    net.topicSummaries['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, topic: summary('T', 3, 3) })
    type TopicPageResult = ReturnType<typeof ok<MessagePage>>
    const requests: ReturnType<typeof deferred<TopicPageResult>>[] = []
    let inFlight = 0
    let maxInFlight = 0
    const opts = net.options('me')
    const raw = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...opts,
      topicsApi: {
        ...opts.topicsApi!,
        listTopicMessages: () => {
          const d = deferred<TopicPageResult>()
          requests.push(d)
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          return d.promise.finally(() => { inFlight-- })
        },
      },
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 3)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: syncAdapter(raw.sync).channel('A'),
        topics: topicsAdapter(raw.topics, 'A'),
        channelId: 'A',
        topicId: 'T',
        topicName: 'キーボード検証',
        selfId: 'me',
      },
    })
    try {
      await settle()
      expect(requests).toHaveLength(1)
      expect(inFlight).toBe(1)

      // Advance versionEpoch while the initial Topic read is held open.
      const beforeEpoch = raw.sync.get().channels.A.versionEpoch
      await raw.sync.settleHistory('A', Array.from({ length: 1501 }, (_, i) => ({
        ...msg(100 + i, null), version: 10_000 + i,
      })))
      expect(raw.sync.get().channels.A.versionEpoch).toBeGreaterThan(beforeEpoch)

      // Pass the 30s request deadline while the first request is still pending.
      await vi.advanceTimersByTimeAsync(30_000)
      await settle()
      flushSync()

      // Must not start a second request while the first is still in flight; show retryable error instead.
      expect(requests).toHaveLength(1)
      expect(inFlight).toBe(1)
      expect(maxInFlight).toBe(1)
      expect(raw.topics.get('A').topic('T').initialized).toBe(false)
      expect(raw.topics.get('A').topic('T').loading).toBe(false)
      expect(raw.topics.get('A').topic('T').error).toBe(true)
      expect(host.querySelector('.ui-skeleton')).toBeNull()
      const retryButtons = buttonsByText(host, '再試行')
      expect(retryButtons).toHaveLength(1)

      // Releasing the timed-out first request leaves the retryable error intact.
      requests[0].resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      flushSync()
      expect(requests).toHaveLength(1)
      expect(inFlight).toBe(0)
      expect(raw.topics.get('A').topic('T').error).toBe(true)

      // Clicking 再試行 starts a fresh request and initializes the TopicView.
      buttonsByText(host, '再試行')[0].click()
      flushSync()
      await settle()
      expect(requests).toHaveLength(2)
      expect(maxInFlight).toBe(1)

      requests[1].resolve(ok({ history_generation: HISTORY_GENERATION, as_of_seq: 3, observed_seq: 3, messages: [t1, t2, t3], has_more: false }))
      await settle()
      flushSync()

      expect(raw.topics.get('A').topic('T').initialized).toBe(true)
      expect(raw.topics.get('A').topic('T').error).toBe(false)
      expect(buttonsByText(host, '再試行')).toHaveLength(0)
      expect(host.querySelector(`[data-message-id="${t1.id}"] .ui-message-row`)).not.toBeNull()
      expect(host.querySelector(`[data-message-id="${t3.id}"] .ui-message-row`)).not.toBeNull()
    } finally {
      await unmount(instance)
      raw.close()
      vi.useRealTimers()
    }
  })

  it('keeps focus on the focused row across a large prepend when scrollTop clamps to current DOM bounds (#1253)', async () => {
    const net = fakeNetwork()
    const older = Array.from({ length: 49 }, (_, i) => ({
      ...record(i + 1, 'A'),
      topic_id: 'T',
      body: `トピック${i + 1}件目`,
    }))
    const latest = { ...record(50, 'A'), topic_id: 'T', body: 'トピック50件目' }
    net.pages.A = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 50, observed_seq: 50, messages: [], has_more: false })
    net.topicSummaries['A:T'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 50, observed_seq: 50, topic: summary('T', 50, 50) })
    let calls = 0
    const opts = net.options('me')
    const raw = createSession({
      selfId: 'me',
      onEnded: vi.fn(),
      ...opts,
      topicsApi: {
        ...opts.topicsApi!,
        listTopicMessages: async () => {
          calls++
          if (calls === 1) {
            return ok({ history_generation: HISTORY_GENERATION, as_of_seq: 50, observed_seq: 50, messages: [latest], has_more: true })
          }
          return ok({ history_generation: HISTORY_GENERATION, as_of_seq: 50, observed_seq: 50, messages: older, has_more: false })
        },
      },
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 50)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const tp = topicsAdapter(raw.topics, 'A')
    const instance = mount(TopicView, {
      target: host as unknown as Element,
      props: {
        channel: syncAdapter(raw.sync).channel('A'),
        topics: tp,
        channelId: 'A',
        topicId: 'T',
        topicName: 'キーボード検証',
        selfId: 'me',
      },
    })
    try {
      await settle()
      flushSync()

      const scrollEl = host.querySelector('.topic-view__scroll')!
      expect(scrollEl).not.toBeNull()
      // Simulate real browser scrollTop clamping against the currently mounted DOM height (spacers + mounted rows).
      const domScrollHeight = () => {
        const spacers = queryAll(scrollEl, 'li.spacer')
        const spacerSum = spacers.reduce((sum, s) => sum + (Number.parseFloat(s.style.getPropertyValue('--row-space')) || 0), 0)
        const rowCount = queryAll(scrollEl, '[data-window-id]').length
        return spacerSum + rowCount * 116
      }
      let scrollTopValue = 0
      Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => 600 })
      Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: domScrollHeight })
      Object.defineProperty(scrollEl, 'scrollTop', {
        configurable: true,
        get: () => scrollTopValue,
        set: (value: number) => {
          const maxScrollTop = Math.max(0, domScrollHeight() - 600)
          scrollTopValue = Math.max(0, Math.min(value, maxScrollTop))
        },
      })

      const rowLatest = host.querySelector(`[data-message-id="${latest.id}"] .ui-message-row`)!
      expect(rowLatest).not.toBeNull()
      rowLatest.focus()
      expect(dom.doc.activeElement).toBe(rowLatest)

      // Prepend 49 older rows above the single-row page: latest must stay mounted and focused despite scrollTop clamping.
      await tp.loadTopic('T')
      await settle()
      flushSync()

      expect(host.querySelector(`[data-message-id="${latest.id}"] .ui-message-row`)).toBe(rowLatest)
      expect(dom.doc.activeElement).toBe(rowLatest)
      expect(scrollTopValue).toBeGreaterThan(0)
    } finally {
      await unmount(instance)
      raw.close()
    }
  })
})
