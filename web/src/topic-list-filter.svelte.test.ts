import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { createSession } from './session'
import { buttonsByText, installMiniDom, MiniDomEvent, queryAll, type MiniElement } from './svelte-dom-test-helpers'
import TopicList from './TopicList.svelte'
import {
  createTopicWorkspaceNavigation,
  createTopicWorkspaceSession,
  HISTORY_GENERATION,
  topicSummaryItem,
  topicWorkspaceOrganization,
} from './topic-workspace-test-helpers'
import type { TopicsAdapter } from './topics.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom()

function setInputValue(input: MiniElement, value: string) {
  input.value = value
  input.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
  flushSync()
}

function filterInputIn(root: MiniElement): MiniElement | undefined {
  return queryAll(root, 'input').find(
    (el) => el.getAttribute('aria-label') === '読み込み済みのトピックを絞り込む',
  )
}

function topicButtonsIn(root: MiniElement): MiniElement[] {
  return queryAll(root, 'button[data-topic-id]')
}

describe('TopicList filter in the right panel', () => {
  it('keeps older-page button on zero matches, loads only on click, applies active filter to newly loaded rows, and sends no requests when typing or clearing', async () => {
    const net = fakeNetwork()
    const baseOptions = net.options('me')
    const baseTopicsApi = baseOptions.topicsApi!
    const mNewest = { ...record(3, 'c1'), id: 'm-3', sender: 'other', body: '最新本文', topic_id: 't-new' }
    const mOlderMatch = { ...record(1, 'c1'), id: 'm-1', sender: 'other', body: '過去本文', topic_id: 't-old-match' }
    const mOlderOther = { ...record(2, 'c1'), id: 'm-2', sender: 'other', body: '別本文', topic_id: 't-old-other' }

    const listTimelineSpy = vi.fn(baseTopicsApi.listTimeline)
    const listTopicsSpy = vi.fn(async (channelId: string, query?: Parameters<typeof baseTopicsApi.listTopics>[1], signal?: AbortSignal) => {
      if (channelId === 'c1' && query?.before_position === undefined) {
        return ok({
          history_generation: HISTORY_GENERATION,
          as_of_seq: 3,
          observed_seq: 3,
          has_more: true,
          topics: [topicSummaryItem('t-new', 'リリース準備', mNewest, { firstSeq: 3, lastSeq: 3 })],
        })
      }
      if (channelId === 'c1' && query?.before_position !== undefined) {
        return ok({
          history_generation: HISTORY_GENERATION,
          as_of_seq: 3,
          observed_seq: 3,
          has_more: false,
          topics: [
            topicSummaryItem('t-old-match', '障害対応ログ', mOlderMatch, { firstSeq: 1, lastSeq: 1 }),
            topicSummaryItem('t-old-other', '定例メモ', mOlderOther, { firstSeq: 2, lastSeq: 2 }),
          ],
        })
      }
      return baseTopicsApi.listTopics(channelId, query, signal)
    })
    const getTopicSummarySpy = vi.fn(baseTopicsApi.getTopicSummary)
    const listTopicMessagesSpy = vi.fn(baseTopicsApi.listTopicMessages)
    const resetTopicApiSpies = () => {
      listTimelineSpy.mockClear()
      listTopicsSpy.mockClear()
      getTopicSummarySpy.mockClear()
      listTopicMessagesSpy.mockClear()
    }
    const expectNoTopicApiCalls = () => {
      expect(listTimelineSpy).not.toHaveBeenCalled()
      expect(listTopicsSpy).not.toHaveBeenCalled()
      expect(getTopicSummarySpy).not.toHaveBeenCalled()
      expect(listTopicMessagesSpy).not.toHaveBeenCalled()
    }

    const rawSession = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
      ...baseOptions,
      topicsApi: {
        listTimeline: listTimelineSpy,
        listTopics: listTopicsSpy,
        getTopicSummary: getTopicSummarySpy,
        listTopicMessages: listTopicMessagesSpy,
      },
    })
    const sessionModel = createTopicWorkspaceSession(rawSession)

    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 3,
      observed_seq: 3,
      has_more: false,
      items: [],
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('c1', 'general')] }))

    const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/c1?panel=topics')
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        navigation,
        session: sessionModel,
        organization: topicWorkspaceOrganization(),
        selectedOrganizationId: 'org-1',
      },
    })

    await settle()
    net.subscribed('c1', 3)
    await settle()
    flushSync()

    const panel = host.querySelector('#panel-content')!
    expect(listTopicsSpy).toHaveBeenCalledTimes(1)
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-new'])

    // Typing a query that matches zero loaded Topics sends no Topic API requests
    resetTopicApiSpies()
    const input = filterInputIn(panel)!
    expect(input).toBeDefined()
    setInputValue(input, '障害対応')
    await settle()
    flushSync()

    expectNoTopicApiCalls()
    expect(topicButtonsIn(panel)).toHaveLength(0)
    expect(panel.textContent).toContain('読み込み済みのトピックに一致する名前がありません。')

    // Older-page button stays available on zero matches, and loads only when clicked
    const loadOlderBtn = buttonsByText(panel, '以前のトピックを読み込む')[0]
    expect(loadOlderBtn).toBeDefined()
    loadOlderBtn!.click()
    flushSync()
    await settle()
    flushSync()

    expect(listTopicsSpy).toHaveBeenCalledTimes(1)
    // Newly loaded rows get the active filter ('障害対応')
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-old-match'])
    expect(panel.textContent).toContain('トピック: 障害対応ログ')
    expect(panel.textContent).not.toContain('トピック: 定例メモ')

    // Clearing the filter sends no Topic API requests and restores all loaded Topics in activity order
    resetTopicApiSpies()
    const clearBtn = buttonsByText(panel, '絞り込みを解除')[0]
    expect(clearBtn).toBeDefined()
    clearBtn!.click()
    flushSync()
    await settle()
    flushSync()

    expectNoTopicApiCalls()
    expect(input.value).toBe('')
    expect(buttonsByText(panel, '絞り込みを解除')).toHaveLength(0)
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual([
      't-new',
      't-old-other',
      't-old-match',
    ])

    navigation.destroy()
    await unmount(instance)
    sessionModel.close()
  })

  it('supports keyboard selection of a filtered Topic and focus restoration inside the panel', async () => {
    const net = fakeNetwork()
    const rawSession = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
      ...net.options('me'),
    })
    const sessionModel = createTopicWorkspaceSession(rawSession)

    const m1 = { ...record(1, 'c1'), id: 'm-1', sender: 'other', body: '本文1', topic_id: 't-alpha' }
    const m2 = { ...record(2, 'c1'), id: 'm-2', sender: 'other', body: '本文2', topic_id: 't-beta' }
    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      items: [],
    })
    net.topicLists.c1 = ok({
      history_generation: HISTORY_GENERATION,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      topics: [
        topicSummaryItem('t-alpha', 'デプロイ計画', m1, { firstSeq: 1, lastSeq: 1 }),
        topicSummaryItem('t-beta', '設計レビュー', m2, { firstSeq: 2, lastSeq: 2 }),
      ],
    })
    net.topicMessages['c1:t-alpha'] = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      messages: [m1],
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('c1', 'general')] }))

    const { navigation, getHref } = createTopicWorkspaceNavigation('/o/org-1/c/c1')
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        navigation,
        session: sessionModel,
        organization: topicWorkspaceOrganization(),
        selectedOrganizationId: 'org-1',
      },
    })

    await settle()
    net.subscribed('c1', 2)
    await settle()
    flushSync()

    // Open the right panel from its header toggle button so opener focus restoration is tracked
    const toggleBtn = queryAll(host, 'button').find((b) =>
      b.getAttribute('aria-label')?.startsWith('パネルを開く'),
    )!
    expect(toggleBtn).toBeDefined()
    toggleBtn.focus()
    toggleBtn.click()
    flushSync()
    await settle()
    flushSync()

    const panel = host.querySelector('#panel-content')!
    const input = filterInputIn(panel)!
    input.focus()
    setInputValue(input, 'ﾃﾞﾌﾟﾛｲ')
    flushSync()

    // Clear filter via button restores focus to the filter input inside the panel
    const clearBtn = buttonsByText(panel, '絞り込みを解除')[0]!
    clearBtn.focus()
    clearBtn.click()
    flushSync()
    expect(dom.doc.activeElement).toBe(input)

    // Filter again and select the matching Topic button via Enter keydown (keyboard activation)
    setInputValue(input, 'ﾃﾞﾌﾟﾛｲ')
    flushSync()
    const filteredButtons = topicButtonsIn(panel)
    expect(filteredButtons.map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-alpha'])
    filteredButtons[0]!.focus()
    filteredButtons[0]!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    flushSync()
    await settle()
    flushSync()

    expect(getHref()).toBe('/o/org-1/c/c1/t/t-alpha?panel=topics')

    // Pressing Escape inside the filter input closes the panel, resets the filter, and restores focus to the panel opener
    input.focus()
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'Escape', bubbles: true }))
    flushSync()
    await settle()
    flushSync()

    expect(host.querySelector('#panel-content')).toBeNull()
    expect(dom.doc.activeElement).toBe(toggleBtn)

    // Reopening the panel starts with an empty filter
    toggleBtn.click()
    flushSync()
    await settle()
    flushSync()

    const reopenedPanel = host.querySelector('#panel-content')!
    expect(filterInputIn(reopenedPanel)?.value).toBe('')
    expect(topicButtonsIn(reopenedPanel).map((b) => b.getAttribute('data-topic-id'))).toEqual([
      't-beta',
      't-alpha',
    ])

    navigation.destroy()
    await unmount(instance)
    sessionModel.close()
  })

  it('drops the previous filter and results on Channel change, Organization change, and access loss', async () => {
    const net = fakeNetwork()
    const rawSession = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
      ...net.options('me'),
    })
    const sessionModel = createTopicWorkspaceSession(rawSession)

    const m1 = { ...record(1, 'c1'), id: 'm-1', sender: 'other', body: 'c1本文', topic_id: 't-c1' }
    const m2 = { ...record(1, 'c2'), id: 'm-2', sender: 'other', body: 'c2本文', topic_id: 't-c2' }
    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [],
    })
    net.timelines.c2 = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [],
    })
    net.topicLists.c1 = ok({
      history_generation: HISTORY_GENERATION,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      topics: [topicSummaryItem('t-c1', 'チャンネル1トピック', m1, { firstSeq: 1, lastSeq: 1 })],
    })
    net.topicLists.c2 = ok({
      history_generation: HISTORY_GENERATION,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      topics: [topicSummaryItem('t-c2', 'チャンネル2トピック', m2, { firstSeq: 1, lastSeq: 1 })],
    })
    net.socket.onReady()
    net.lists[0].resolve(
      ok({
        history_generation: HISTORY_GENERATION,
        channels: [channel('c1', 'general'), channel('c2', 'random')],
      }),
    )

    const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/c1?panel=topics')
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        navigation,
        session: sessionModel,
        organization: topicWorkspaceOrganization(),
        selectedOrganizationId: 'org-1',
      },
    })

    await settle()
    net.subscribed('c1', 1)
    await settle()
    flushSync()

    const panel = host.querySelector('#panel-content')!
    const input = filterInputIn(panel)!
    setInputValue(input, '存在しない')
    expect(panel.textContent).toContain('読み込み済みのトピックに一致する名前がありません。')

    // 1. Channel change drops the previous filter and shows the new Channel's Topics
    const randomChannelBtn = queryAll(host, '#channel-content button').find((b) =>
      b.textContent.includes('random'),
    )!
    expect(randomChannelBtn).toBeDefined()
    randomChannelBtn.click()
    flushSync()
    await settle()
    net.subscribed('c2', 1)
    await settle()
    flushSync()

    expect(filterInputIn(panel)?.value).toBe('')
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-c2'])

    // 2. Access loss removes the filter and results with the panel content
    setInputValue(filterInputIn(panel)!, 'チャンネル2')
    expect(filterInputIn(panel)?.value).toBe('チャンネル2')

    net.event({ type: 'channel_access_lost', channel_id: 'c2' })
    flushSync()
    await settle()
    flushSync()

    expect(filterInputIn(panel)).toBeUndefined()
    expect(topicButtonsIn(panel)).toHaveLength(0)
    expect(panel.textContent).toContain('このチャンネルは利用できません。')

    navigation.destroy()
    await unmount(instance)
    sessionModel.close()
  })

  it('resets the filter and hides rows when Organization changes, unavailable or revoked toggles without unmounting TopicList', async () => {
    const m1 = { ...record(1, 'c1'), id: 'm-1', sender: 'other', body: '本文', topic_id: 't-1' }
    const makeTopicsAdapter = (): TopicsAdapter =>
      ({
        get state() {
          return {
            unavailable: false,
            list: { asOfSeq: 1, hasMore: false, hasNewer: false, following: true, newerCount: 0, loading: false, error: false },
            topics: [
              {
                kind: 'topic',
                topicId: 't-1',
                position: 1,
                baseline: { asOfSeq: 1, summary: topicSummaryItem('t-1', '仕様確認', m1, { firstSeq: 1, lastSeq: 1 }) },
                latestMessage: m1,
                messageCount: 1,
                summaryError: null,
              },
            ],
          }
        },
        loadList: vi.fn(),
        ensureSummary: vi.fn(),
        retrySummary: vi.fn(),
      }) as unknown as TopicsAdapter

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const topics = makeTopicsAdapter()
    const props = $state({
      topics,
      organizationId: 'org-1',
      channelId: 'c1',
      unavailable: false,
      revoked: false,
      onselecttopic: vi.fn(),
    })

    const instance = mount(TopicList, {
      target: host as unknown as Element,
      props,
    })
    flushSync()

    const input = filterInputIn(host)!
    setInputValue(input, '仕様')
    expect(input.value).toBe('仕様')
    expect(topicButtonsIn(host)).toHaveLength(1)

    // Reactive Organization change without unmounting resets the filter
    props.organizationId = 'org-2'
    flushSync()
    expect(filterInputIn(host)?.value).toBe('')

    // Access loss drops the filter and results; even if access returns, previous filter does not come back
    setInputValue(filterInputIn(host)!, '仕様')
    expect(filterInputIn(host)?.value).toBe('仕様')

    props.unavailable = true
    flushSync()
    expect(filterInputIn(host)).toBeUndefined()
    expect(topicButtonsIn(host)).toHaveLength(0)
    expect(host.textContent).toContain('このチャンネルは利用できません。')

    props.unavailable = false
    flushSync()
    expect(filterInputIn(host)?.value).toBe('')
    expect(topicButtonsIn(host)).toHaveLength(1)

    // Revocation alone hides retained rows at once, even while the Topics snapshot is still available
    setInputValue(filterInputIn(host)!, '仕様')
    props.revoked = true
    flushSync()
    expect(filterInputIn(host)).toBeUndefined()
    expect(topicButtonsIn(host)).toHaveLength(0)
    expect(host.textContent).toContain('このチャンネルは利用できません。')

    props.revoked = false
    flushSync()
    expect(filterInputIn(host)?.value).toBe('')
    expect(topicButtonsIn(host)).toHaveLength(1)

    await unmount(instance)
  })

  it('resets the filter on channel_access_revoked before channel_access_lost so regaining access on the same route shows unfiltered rows', async () => {
    const net = fakeNetwork()
    const rawSession = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
      ...net.options('me'),
    })
    const sessionModel = createTopicWorkspaceSession(rawSession)

    const m1 = { ...record(1, 'c1'), id: 'm-1', sender: 'other', body: '本文1', topic_id: 't-one' }
    const m2 = { ...record(2, 'c1'), id: 'm-2', sender: 'other', body: '本文2', topic_id: 't-two' }
    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      items: [],
    })
    net.topicLists.c1 = ok({
      history_generation: HISTORY_GENERATION,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      topics: [
        topicSummaryItem('t-one', 'リリース計画', m1, { firstSeq: 1, lastSeq: 1 }),
        topicSummaryItem('t-two', '設計レビュー', m2, { firstSeq: 2, lastSeq: 2 }),
      ],
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('c1', 'general')] }))

    const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/c1?panel=topics')
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        navigation,
        session: sessionModel,
        organization: topicWorkspaceOrganization(),
        selectedOrganizationId: 'org-1',
      },
    })

    await settle()
    net.subscribed('c1', 2)
    await settle()
    flushSync()

    const panel = host.querySelector('#panel-content')!
    setInputValue(filterInputIn(panel)!, 'リリース')
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-one'])

    // A9 revoke hides rows while timeline status stays ready (no channel_access_lost yet)
    net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
    flushSync()
    await settle()
    flushSync()
    expect(topicButtonsIn(panel)).toHaveLength(0)

    // Regaining access on the same route must not re-apply the pre-revoke filter
    net.event({ type: 'channel_access_gained', channel_id: 'c1' })
    flushSync()
    await settle()
    for (const pending of net.lists) {
      pending.resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('c1', 'general')] }))
    }
    await settle()
    flushSync()

    expect(filterInputIn(panel)?.value).toBe('')
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-two', 't-one'])

    navigation.destroy()
    await unmount(instance)
    sessionModel.close()
  })

  it('keeps the older-page button reachable when a live deletion removes the last loaded Topic while more pages exist', async () => {
    const net = fakeNetwork()
    const baseOptions = net.options('me')
    const mNewest = { ...record(3, 'c1'), id: 'm-3', sender: 'other', body: '最新本文', topic_id: 't-new' }
    const mOlder = { ...record(1, 'c1'), id: 'm-1', sender: 'other', body: '過去本文', topic_id: 't-old' }

    const rawSession = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
      ...baseOptions,
      topicsApi: {
        ...baseOptions.topicsApi!,
        async listTopics(channelId, query, signal) {
          if (channelId === 'c1' && query?.before_position === undefined) {
            return ok({
              history_generation: HISTORY_GENERATION,
              as_of_seq: 3,
              observed_seq: 3,
              has_more: true,
              topics: [topicSummaryItem('t-new', '削除されるトピック', mNewest, { firstSeq: 3, lastSeq: 3 })],
            })
          }
          if (channelId === 'c1' && query?.before_position !== undefined) {
            return ok({
              history_generation: HISTORY_GENERATION,
              as_of_seq: 3,
              observed_seq: 3,
              has_more: false,
              topics: [topicSummaryItem('t-old', '過去のトピック', mOlder, { firstSeq: 1, lastSeq: 1 })],
            })
          }
          return baseOptions.topicsApi!.listTopics(channelId, query, signal)
        },
      },
    })
    const sessionModel = createTopicWorkspaceSession(rawSession)

    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 3,
      observed_seq: 3,
      has_more: false,
      items: [],
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('c1', 'general')] }))

    const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/c1?panel=topics')
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        navigation,
        session: sessionModel,
        organization: topicWorkspaceOrganization(),
        selectedOrganizationId: 'org-1',
      },
    })

    await settle()
    net.subscribed('c1', 3)
    await settle()
    flushSync()

    const panel = host.querySelector('#panel-content')!
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-new'])

    // Live deletion removes the only loaded Topic while has_more is still true
    net.event({
      type: 'message',
      kind: 'delete',
      seq: 4,
      message: { ...mNewest, version: 4, deleted: true, body: undefined, mentions: undefined },
    })
    flushSync()
    await settle()
    flushSync()

    expect(topicButtonsIn(panel)).toHaveLength(0)
    expect(panel.textContent).not.toContain('まだトピックがありません。')
    const loadOlderBtn = buttonsByText(panel, '以前のトピックを読み込む')[0]
    expect(loadOlderBtn).toBeDefined()

    // Clicking the older-page button loads the next page
    loadOlderBtn!.click()
    flushSync()
    await settle()
    flushSync()

    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-old'])

    navigation.destroy()
    await unmount(instance)
    sessionModel.close()
  })

  it('keeps an active filter visible and clearable when a live deletion removes the last loaded Topic', async () => {
    const net = fakeNetwork()
    const baseOptions = net.options('me')
    const mOnly = { ...record(3, 'c1'), id: 'm-3', sender: 'other', body: '本文', topic_id: 't-only' }

    const rawSession = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
      ...baseOptions,
      topicsApi: {
        ...baseOptions.topicsApi!,
        async listTopics(channelId, query, signal) {
          if (channelId === 'c1') {
            return ok({
              history_generation: HISTORY_GENERATION,
              as_of_seq: 3,
              observed_seq: 3,
              has_more: false,
              topics: [topicSummaryItem('t-only', '削除されるトピック', mOnly, { firstSeq: 3, lastSeq: 3 })],
            })
          }
          return baseOptions.topicsApi!.listTopics(channelId, query, signal)
        },
      },
    })
    const sessionModel = createTopicWorkspaceSession(rawSession)

    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation: HISTORY_GENERATION,
      as_of_seq: 3,
      observed_seq: 3,
      has_more: false,
      items: [],
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel('c1', 'general')] }))

    const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/c1?panel=topics')
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        navigation,
        session: sessionModel,
        organization: topicWorkspaceOrganization(),
        selectedOrganizationId: 'org-1',
      },
    })

    await settle()
    net.subscribed('c1', 3)
    await settle()
    flushSync()

    const panel = host.querySelector('#panel-content')!
    setInputValue(filterInputIn(panel)!, '削除')
    expect(topicButtonsIn(panel).map((b) => b.getAttribute('data-topic-id'))).toEqual(['t-only'])

    net.event({
      type: 'message',
      kind: 'delete',
      seq: 4,
      message: { ...mOnly, version: 4, deleted: true, body: undefined, mentions: undefined },
    })
    flushSync()
    await settle()
    flushSync()

    expect(topicButtonsIn(panel)).toHaveLength(0)
    const input = filterInputIn(panel)
    expect(input).toBeDefined()
    expect(input!.value).toBe('削除')
    expect(panel.textContent).toContain('読み込み済みのトピックに一致する名前がありません。')
    expect(panel.textContent).not.toContain('まだトピックがありません。')

    const clearBtn = buttonsByText(panel, '絞り込みを解除')[0]
    expect(clearBtn).toBeDefined()
    clearBtn!.click()
    flushSync()

    const inputAfterClear = filterInputIn(panel)
    expect(inputAfterClear).toBe(input)
    expect(inputAfterClear!.value).toBe('')
    expect(dom.doc.activeElement).toBe(inputAfterClear)
    expect(buttonsByText(panel, '絞り込みを解除')).toHaveLength(0)
    expect(panel.textContent).not.toContain('読み込み済みのトピックに一致する名前がありません。')
    expect(panel.textContent).toContain('まだトピックがありません。')

    navigation.destroy()
    await unmount(instance)
    sessionModel.close()
  })
})
