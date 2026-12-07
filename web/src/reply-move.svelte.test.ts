import { flushSync, mount, unmount } from 'svelte'
import { expect, it, vi } from 'vitest'
import type * as api from './api'
import type { MoveChainResponse, ReplyChainPage, Result } from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { repliesAdapter } from './replies.svelte'
import ReplyPanel from './ReplyPanel.svelte'
import { createMountReplyPanelForMove } from './reply-move-test-helpers'
import { createSession } from './session'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import { deferred, summary } from './topic-test-helpers'
import { buttonsByText, installMiniDom, MiniDomEvent, queryAll } from './svelte-dom-test-helpers'

const dom = installMiniDom()
const mountReplyPanelForMove = createMountReplyPanelForMove(dom)

it('ReplyPanel トピックに移動 disables submit until chainVersion is ready, moves to existing or new Topic, retries unknown outcomes, and renders every Japanese failure message', async () => {
  const net = fakeNetwork()
  const moveChainApi = vi.fn()
  const rawSession = createSession({
    selfId: 'me',
    organizationId: 'org-1',
    onEnded: () => {},
    moveChainApi,
    ...net.options('me'),
  })
  net.socket.onReady()
  const rootMsg = { ...record(1, 'A'), id: 'id1', body: 'ルート' }
  const topicT = summary('topic-existing', 5, 2)
  net.timelines.A = ok({
    authors: { identities: [] },
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 5,
    observed_seq: 5,
    has_more: false,
    items: [{ kind: 'message', message: rootMsg }, { kind: 'topic', topic: topicT }],
  })
  net.topicLists.A = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 5,
    observed_seq: 5,
    topics: [topicT],
    has_more: false,
  })
  // First open with chain_version omitted (0) so chainVersion is undefined
  net.replyChains[`A:${rootMsg.id}`] = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 1,
    observed_seq: 1,
    root_id: rootMsg.id,
    chain_version: 0,
    messages: [rootMsg],
    has_more: false,
  })
  net.lists[0].resolve(ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    channels: [channel('A', 'general')],
  }))
  await settle()
  net.subscribed('A', 5)
  await settle()

  await rawSession.topics.loadList('A')
  await rawSession.replies.open('A', rootMsg)
  expect(rawSession.replies.get('A').chainVersion).toBeUndefined()

  const moveChain = vi.fn()
  const announced: string[] = []
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const channelAdapter = syncAdapter(rawSession.sync).channel('A')
  const replies = repliesAdapter(rawSession.replies, 'A', rawSession.replyCounts, moveChain)
  const topics = topicsAdapter(rawSession.topics, 'A')

  const instance = mount(ReplyPanel, {
    target: host as unknown as Element,
    props: {
      channel: channelAdapter,
      replies,
      topics,
      moveChain,
      onannounce: (m: string) => announced.push(m),
      channelId: 'A',
      anchorMessageId: rootMsg.id,
      resolvedAnchor: rootMsg,
    },
  })

  try {
    await settle()
    flushSync()

    // Open Move dialog while chainVersion is not ready: submit button is disabled
    const openBtn = buttonsByText(host, 'トピックに移動')[0]
    expect(openBtn).toBeDefined()
    openBtn.click()
    flushSync()
    await settle()
    flushSync()

    const dialog = host.querySelector('dialog:modal')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('返信のつながりを読み込んでいます…')
    const submitBtn = () => buttonsByText(dialog, 'トピックに移動')[0]
    expect(submitBtn().disabled).toBe(true)

    // Refresh chain so chainVersion becomes ready
    net.replyChains[`A:${rootMsg.id}`] = ok({
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 5,
      observed_seq: 5,
      root_id: rootMsg.id,
      chain_version: 5,
      messages: [rootMsg],
      has_more: false,
    })
    await rawSession.replies.loadOlder('A')
    await settle()
    flushSync()

    expect(rawSession.replies.get('A').chainVersion).toBe(5)
    expect(dialog.textContent).not.toContain('返信のつながりを読み込んでいます…')
    expect(submitBtn().disabled).toBe(false)

    // 1. Existing Topic destination -> check each failure outcome and Japanese message
    const failureCases: Array<[ Awaited<ReturnType<typeof replies.move>>, string ]> = [
      [{ kind: 'conflict', error: 'version_conflict', refreshed: true }, '返信のつながりが更新されました。最新の状態を読み込みましたので、もう一度お試しください。'],
      [{ kind: 'too_large' }, 'メッセージが1,000件を超える返信のつながりは移動できません。'],
      [{ kind: 'denied' }, 'この返信のつながりをトピックに移動する権限がありません。'],
      [{ kind: 'not_found' }, '移動対象の返信のつながりまたは移動先のトピックが見つかりません。'],
      [{ kind: 'snapshot_expired' }, '表示していた情報が古くなりました。もう一度お試しください。'],
      [{ kind: 'history_generation_changed' }, '履歴が更新されました。読み込み直してから、もう一度お試しください。'],
      [{ kind: 'baseline_unavailable' }, '返信のつながりを読み込んでから、もう一度お試しください。'],
      [{ kind: 'superseded' }, '移動対象が変更されたため、移動を中断しました。もう一度お試しください。'],
      [{ kind: 'failed', status: 400, error: 'invalid_input' }, 'トピックに移動できませんでした。入力内容を確認して、もう一度お試しください。'],
    ]

    for (const [outcome, expectedMessage] of failureCases) {
      moveChain.mockResolvedValueOnce(outcome)
      submitBtn().click()
      await settle()
      flushSync()
      expect(moveChain).toHaveBeenLastCalledWith('A', rootMsg.id, { topicId: 'topic-existing' })
      const alertEl = dialog.querySelector('[role="alert"]')
      expect(alertEl?.textContent).toBe(expectedMessage)
      expect(buttonsByText(dialog, '再試行')).toHaveLength(0)
    }

    // 2. Unknown outcome offers 再試行 that calls retry(), and moved closes dialog and announces
    const receipt = {
      history_generation: '00000000-0000-4000-8000-000000000515',
      move_seq: 6,
      operation_id: 'op-1',
      root_id: rootMsg.id,
      destination_topic_id: 'topic-existing',
      chain_version: 6,
      operation_version: 6,
      topic_id: 'topic-existing',
    }
    const retryFn = vi.fn().mockResolvedValueOnce({ kind: 'moved' as const, receipt })
    moveChain.mockResolvedValueOnce({ kind: 'unknown' as const, retry: retryFn })
    submitBtn().click()
    await settle()
    flushSync()

    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      '移動を確認できませんでした。通信状況を確認して、もう一度お試しください。',
    )
    const retryBtn = buttonsByText(dialog, '再試行')[0]
    expect(retryBtn).toBeDefined()
    retryBtn.click()
    await settle()
    flushSync()

    expect(retryFn).toHaveBeenCalledTimes(1)
    expect(host.querySelector('dialog:modal')).toBeNull()
    expect(host.textContent).toContain('トピックに移動しました。')
    expect(announced).toEqual(['トピックに移動しました。'])

    // 3. Reopen dialog, switch to new Topic name, validate Topic name and submit { topicName }
    openBtn.click()
    flushSync()
    await settle()
    flushSync()

    const dialog2 = host.querySelector('dialog:modal')!
    const newRadio = queryAll(dialog2, 'input[type="radio"]').find((r) => r.getAttribute('value') === 'new')!
    newRadio.checked = true
    newRadio.dispatchEvent(new MiniDomEvent('change', { bubbles: true }))
    flushSync()

    const nameInput = dialog2.querySelector('input[name="move_topic_name"]')!
    expect(buttonsByText(dialog2, 'トピックに移動')[0].disabled).toBe(true)

    // Invalid surrounding whitespace shows topicNameError without calling moveChain
    const callsBefore = moveChain.mock.calls.length
    nameInput.value = ' 前後空白 '
    nameInput.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    flushSync()
    buttonsByText(dialog2, 'トピックに移動')[0].click()
    await settle()
    flushSync()
    expect(moveChain).toHaveBeenCalledTimes(callsBefore)
    expect(dialog2.querySelector('[role="alert"]')?.textContent).toBe(
      'トピック名の前後に空白を入れず、1〜60文字にしてください。',
    )

    // Valid new Topic name calls moveChain with { topicName }
    nameInput.value = '新規移動トピック'
    nameInput.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    flushSync()
    moveChain.mockResolvedValueOnce({ kind: 'moved' as const, receipt })
    buttonsByText(dialog2, 'トピックに移動')[0].click()
    await settle()
    flushSync()

    expect(moveChain).toHaveBeenLastCalledWith('A', rootMsg.id, { topicName: '新規移動トピック' })
    expect(host.querySelector('dialog:modal')).toBeNull()
  } finally {
    await unmount(instance)
    rawSession.close()
  }
})

it('ReplyPanel reuses the saved Move POST on form resubmit after a timeout', async () => {
  vi.useFakeTimers()
  const firstPost = deferred<Result<MoveChainResponse>>()
  const moveChainApi = vi.fn().mockReturnValueOnce(firstPost.promise)
  const net = fakeNetwork()
  const baseOptions = net.options('me')
  const delayedChainReads: Array<Promise<Result<ReplyChainPage>>> = []
  let opSeq = 0
  const rawSession = createSession({
    selfId: 'me',
    organizationId: 'org-1',
    onEnded: () => {},
    moveChainApi,
    ...baseOptions,
    repliesApi: {
      listReplyChain: (channel, anchor, query) =>
        delayedChainReads.shift() ?? baseOptions.repliesApi!.listReplyChain(channel, anchor, query),
    },
    sync: {
      ...baseOptions.sync,
      newId: () => `op-${++opSeq}`,
      requestTimeoutMs: 20,
    },
  })
  net.socket.onReady()
  const rootMsg = { ...record(1, 'A'), id: 'id1', body: 'ルート', version: 10 }
  net.timelines.A = ok({
    authors: { identities: [] },
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    has_more: false,
    items: [{ kind: 'message', message: rootMsg }],
  })
  net.topicLists.A = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    topics: [],
    has_more: false,
  })
  net.replyChains[`A:${rootMsg.id}`] = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    root_id: rootMsg.id,
    chain_version: 10,
    messages: [rootMsg],
    has_more: false,
  })
  net.lists[0].resolve(ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    channels: [channel('A', 'general')],
  }))
  await settle()
  net.subscribed('A', 10)
  await settle()

  await rawSession.topics.loadList('A')
  await rawSession.replies.open('A', rootMsg)

  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const channelAdapter = syncAdapter(rawSession.sync).channel('A')
  const replies = repliesAdapter(rawSession.replies, 'A', rawSession.replyCounts, rawSession.moveChain)
  const topics = topicsAdapter(rawSession.topics, 'A')

  const receipt: MoveChainResponse = {
    history_generation: '00000000-0000-4000-8000-000000000515',
    move_seq: 26,
    operation_id: 'op-1',
    root_id: rootMsg.id,
    destination_topic_id: 'topic-release',
    chain_version: 26,
    operation_version: 26,
    topic_id: 'topic-release',
  }

  const instance = mount(ReplyPanel, {
    target: host as unknown as Element,
    props: {
      channel: channelAdapter,
      replies,
      topics,
      moveChain: rawSession.moveChain,
      channelId: 'A',
      anchorMessageId: rootMsg.id,
      resolvedAnchor: rootMsg,
    },
  })

  try {
    await settle()
    flushSync()

    buttonsByText(host, 'トピックに移動')[0].click()
    flushSync()
    await settle()
    flushSync()

    const dialog = host.querySelector('dialog:modal')!
    const nameInput = dialog.querySelector('input[name="move_topic_name"]')!
    nameInput.value = 'リリース'
    nameInput.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    flushSync()

    // First submit times out -> unknown outcome
    buttonsByText(dialog, 'トピックに移動')[0].click()
    await vi.advanceTimersByTimeAsync(25)
    await settle()
    flushSync()

    expect(moveChainApi).toHaveBeenCalledTimes(1)
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      '移動を確認できませんでした。通信状況を確認して、もう一度お試しください。',
    )

    // Even if the chain is temporarily invalidated (chainVersion undefined), submit stays enabled to reuse the saved POST
    const delayedRead = deferred<Result<ReplyChainPage>>()
    delayedChainReads.push(delayedRead.promise)
    net.event({
      type: 'message',
      kind: 'move',
      seq: 20,
      version: 20,
      channel_id: 'A',
      history_generation: '00000000-0000-4000-8000-000000000515',
      operation_id: '00000000-0000-4000-8000-000000000777',
      root_id: rootMsg.id,
      source_topic_id: null,
      destination_topic_id: 'topic-other',
    })
    await settle()
    flushSync()
    expect(rawSession.replies.get('A').chainVersion).toBeUndefined()
    expect(buttonsByText(dialog, 'トピックに移動')[0].disabled).toBe(false)

    // Resubmit form (button or Enter) reuses the saved POST with identical operation_id and expected_version
    moveChainApi.mockResolvedValueOnce(ok(receipt))
    buttonsByText(dialog, 'トピックに移動')[0].click()
    await settle()
    flushSync()

    expect(moveChainApi).toHaveBeenCalledTimes(2)
    expect(moveChainApi.mock.calls[0][2]).toEqual({
      history_generation: '00000000-0000-4000-8000-000000000515',
      operation_id: 'op-1',
      expected_version: 10,
      topic_name: 'リリース',
    })
    expect(moveChainApi.mock.calls[1][2]).toEqual(moveChainApi.mock.calls[0][2])
    expect(host.querySelector('dialog:modal')).toBeNull()
  } finally {
    await unmount(instance)
    rawSession.close()
  }
})

it('ReplyPanel hides retained rows and the source Topic label and shows loading while moveInvalidated is set', async () => {
  const net = fakeNetwork()
  const baseOptions = net.options('me')
  const delayedChainReads: Array<Promise<Result<ReplyChainPage>>> = []
  const rawSession = createSession({
    selfId: 'me',
    organizationId: 'org-1',
    onEnded: () => {},
    ...baseOptions,
    repliesApi: {
      listReplyChain: (channel, anchor, query) =>
        delayedChainReads.shift() ?? baseOptions.repliesApi!.listReplyChain(channel, anchor, query),
    },
  })
  net.socket.onReady()
  const topicA = summary('topic-a', 10, 2)
  const topicB = summary('topic-b', 11, 2)
  const rootMsg = { ...record(1, 'A'), id: 'id1', topic_id: 'topic-a', body: 'トピックAのルート', version: 10 }
  const replyMsg = { ...record(2, 'A'), id: 'id2', reply_to: 'id1', reply_root_id: 'id1', topic_id: 'topic-a', body: 'トピックAの返信', version: 10 }
  net.timelines.A = ok({
    authors: { identities: [] },
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    has_more: false,
    items: [{ kind: 'topic', topic: topicA }],
  })
  net.topicLists.A = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    topics: [topicA, topicB],
    has_more: false,
  })
  net.replyChains[`A:${replyMsg.id}`] = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    root_id: rootMsg.id,
    chain_version: 10,
    messages: [rootMsg, replyMsg],
    has_more: false,
  })
  net.lists[0].resolve(ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    channels: [channel('A', 'general')],
  }))
  await settle()
  net.subscribed('A', 10)
  await settle()

  await rawSession.topics.loadList('A')
  await rawSession.replies.open('A', replyMsg)

  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const channelAdapter = syncAdapter(rawSession.sync).channel('A')
  const replies = repliesAdapter(rawSession.replies, 'A', rawSession.replyCounts, rawSession.moveChain)
  const topics = topicsAdapter(rawSession.topics, 'A')

  const instance = mount(ReplyPanel, {
    target: host as unknown as Element,
    props: {
      channel: channelAdapter,
      replies,
      topics,
      channelId: 'A',
      anchorMessageId: replyMsg.id,
      resolvedAnchor: replyMsg,
    },
  })

  try {
    await settle()
    flushSync()

    expect(host.textContent).toContain('トピック: Topic topic-a')
    expect(host.textContent).toContain('トピックAのルート')
    expect(host.textContent).toContain('トピックAの返信')

    // Delay the covering chain read on Move
    const delayedChain = deferred<Result<ReplyChainPage>>()
    delayedChainReads.push(delayedChain.promise)
    net.topicLists.A = ok({
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 11,
      observed_seq: 11,
      topics: [topicA, topicB],
      has_more: false,
    })
    net.timelines.A = ok({
      authors: { identities: [] },
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 11,
      observed_seq: 11,
      has_more: false,
      items: [{ kind: 'topic', topic: topicB }],
    })
    net.event({
      type: 'message',
      kind: 'move',
      seq: 11,
      version: 11,
      channel_id: 'A',
      history_generation: '00000000-0000-4000-8000-000000000515',
      operation_id: '00000000-0000-4000-8000-000000000999',
      root_id: rootMsg.id,
      source_topic_id: 'topic-a',
      destination_topic_id: 'topic-b',
    })
    await settle()
    flushSync()

    expect(replies.state.moveInvalidated).toBe(true)
    expect(host.textContent).not.toContain('トピック: Topic topic-a')
    expect(host.textContent).not.toContain('トピックAのルート')
    expect(host.textContent).not.toContain('トピックAの返信')
    expect(host.querySelector('[aria-busy="true"]')).not.toBeNull()

    // Resolve covering chain read -> renders Topic B and moved rows
    const movedRoot = { ...rootMsg, topic_id: 'topic-b', version: 11 }
    const movedReply = { ...replyMsg, topic_id: 'topic-b', version: 11 }
    delayedChain.resolve(ok({
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 11,
      observed_seq: 11,
      root_id: rootMsg.id,
      chain_version: 11,
      messages: [movedRoot, movedReply],
      has_more: false,
    }))
    await settle()
    flushSync()

    expect(replies.state.moveInvalidated).toBe(false)
    expect(host.textContent).toContain('トピック: Topic topic-b')
    expect(host.textContent).toContain('トピックAのルート')
    expect(host.textContent).toContain('トピックAの返信')
  } finally {
    await unmount(instance)
    rawSession.close()
  }
})

it('ReplyPanel migrates the Composer draft when an open chain with a descendant anchor moves from Topic A to Topic B', async () => {
  const net = fakeNetwork()
  const rawSession = createSession({
    selfId: 'me',
    organizationId: 'org-1',
    onEnded: () => {},
    ...net.options('me'),
  })
  net.socket.onReady()
  const topicA = summary('topic-a', 10, 2)
  const topicB = summary('topic-b', 11, 2)
  const rootMsg = { ...record(1, 'A'), id: 'id1', topic_id: 'topic-a', body: 'ルート', version: 10 }
  const descAnchor = { ...record(2, 'A'), id: 'id2', reply_to: 'id1', reply_root_id: 'id1', topic_id: 'topic-a', body: '子孫アンカー', version: 10 }
  net.timelines.A = ok({
    authors: { identities: [] },
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    has_more: false,
    items: [{ kind: 'topic', topic: topicA }],
  })
  net.topicLists.A = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    topics: [topicA, topicB],
    has_more: false,
  })
  net.replyChains[`A:${descAnchor.id}`] = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 10,
    observed_seq: 10,
    root_id: rootMsg.id,
    chain_version: 10,
    messages: [rootMsg, descAnchor],
    has_more: false,
  })
  net.lists[0].resolve(ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    channels: [channel('A', 'general')],
  }))
  await settle()
  net.subscribed('A', 10)
  await settle()

  await rawSession.topics.loadList('A')
  await rawSession.replies.open('A', descAnchor)

  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const channelAdapter = syncAdapter(rawSession.sync).channel('A')
  const replies = repliesAdapter(rawSession.replies, 'A', rawSession.replyCounts, rawSession.moveChain)
  const topics = topicsAdapter(rawSession.topics, 'A')

  const instance = mount(ReplyPanel, {
    target: host as unknown as Element,
    props: {
      channel: channelAdapter,
      replies,
      topics,
      channelId: 'A',
      anchorMessageId: descAnchor.id,
      resolvedAnchor: descAnchor,
    },
  })

  try {
    await settle()
    flushSync()

    const textarea = host.querySelector('textarea')!
    textarea.value = '移動前の下書きテキスト'
    textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    flushSync()
    expect(channelAdapter.reply(rootMsg.id, 'topic-a').composer.draft).toBe('移動前の下書きテキスト')

    // Move the chain from topic-a to topic-b
    const movedRoot = { ...rootMsg, topic_id: 'topic-b', version: 11 }
    const movedDesc = { ...descAnchor, topic_id: 'topic-b', version: 11 }
    net.replyChains[`A:${descAnchor.id}`] = ok({
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 11,
      observed_seq: 11,
      root_id: rootMsg.id,
      chain_version: 11,
      messages: [movedRoot, movedDesc],
      has_more: false,
    })
    net.event({
      type: 'message',
      kind: 'move',
      seq: 11,
      version: 11,
      channel_id: 'A',
      history_generation: '00000000-0000-4000-8000-000000000515',
      operation_id: '00000000-0000-4000-8000-000000000998',
      root_id: rootMsg.id,
      source_topic_id: 'topic-a',
      destination_topic_id: 'topic-b',
    })
    await settle()
    flushSync()

    expect(replies.state.topicId).toBe('topic-b')
    expect(host.querySelector('textarea')?.value).toBe('移動前の下書きテキスト')
    expect(channelAdapter.reply(rootMsg.id, 'topic-b').composer.draft).toBe('移動前の下書きテキスト')
    expect(channelAdapter.reply(rootMsg.id, 'topic-a').composer.draft).toBe('')
  } finally {
    await unmount(instance)
    rawSession.close()
  }
})

it('ReplyPanel renders a refresh failure message and keyboard-reachable 再読み込み action on version_conflict with failed chain GET', async () => {
  const net = fakeNetwork()
  const moveChainApi = vi.fn().mockResolvedValueOnce({
    ok: false,
    kind: 'http',
    status: 409,
    error: 'version_conflict',
  })
  const rawSession = createSession({
    selfId: 'me',
    organizationId: 'org-1',
    onEnded: () => {},
    moveChainApi,
    ...net.options('me'),
  })
  net.socket.onReady()
  const topicT = summary('topic-existing', 5, 2)
  const rootMsg = { ...record(1, 'A'), id: 'id1', body: 'ルート', version: 5 }
  net.timelines.A = ok({
    authors: { identities: [] },
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 5,
    observed_seq: 5,
    has_more: false,
    items: [{ kind: 'message', message: rootMsg }, { kind: 'topic', topic: topicT }],
  })
  net.topicLists.A = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 5,
    observed_seq: 5,
    topics: [topicT],
    has_more: false,
  })
  net.replyChains[`A:${rootMsg.id}`] = ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    as_of_seq: 5,
    observed_seq: 5,
    root_id: rootMsg.id,
    chain_version: 5,
    messages: [rootMsg],
    has_more: false,
  })
  net.lists[0].resolve(ok({
    history_generation: '00000000-0000-4000-8000-000000000515',
    channels: [channel('A', 'general')],
  }))
  await settle()
  net.subscribed('A', 5)
  await settle()

  await rawSession.topics.loadList('A')
  await rawSession.replies.open('A', rootMsg)

  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const channelAdapter = syncAdapter(rawSession.sync).channel('A')
  const replies = repliesAdapter(rawSession.replies, 'A', rawSession.replyCounts, rawSession.moveChain)
  const topics = topicsAdapter(rawSession.topics, 'A')
  const loadMoreSpy = vi.spyOn(replies, 'loadMore')

  const instance = mount(ReplyPanel, {
    target: host as unknown as Element,
    props: {
      channel: channelAdapter,
      replies,
      topics,
      channelId: 'A',
      anchorMessageId: rootMsg.id,
      resolvedAnchor: rootMsg,
    },
  })

  try {
    await settle()
    flushSync()

    buttonsByText(host, 'トピックに移動')[0].click()
    flushSync()
    await settle()
    flushSync()

    const dialog = host.querySelector('dialog:modal')!
    // Make the conflict refresh GET fail
    net.replyChains[`A:${rootMsg.id}`] = { ok: false, kind: 'network' }
    buttonsByText(dialog, 'トピックに移動')[0].click()
    await settle()
    flushSync()

    const alertText = dialog.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alertText).not.toContain('最新の状態を読み込みました')
    expect(alertText).toContain('最新の状態を読み込めませんでした')

    const reloadBtn = buttonsByText(dialog, '再読み込み')[0]
    expect(reloadBtn).toBeDefined()
    expect(reloadBtn.tabIndex).toBe(0)

    // Clicking 再読み込み calls replies.loadMore() and restores the baseline
    net.replyChains[`A:${rootMsg.id}`] = ok({
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 12,
      observed_seq: 12,
      root_id: rootMsg.id,
      chain_version: 12,
      messages: [rootMsg],
      has_more: false,
    })
    reloadBtn.click()
    await settle()
    flushSync()

    expect(loadMoreSpy).toHaveBeenCalledTimes(1)
    expect(replies.state.chainVersion).toBe(12)
    expect(buttonsByText(dialog, 'トピックに移動')[0].disabled).toBe(false)
  } finally {
    await unmount(instance)
    rawSession.close()
  }
})

it('ReplyPanel keeps text typed during Move invalidation in the descendant chain Composer', async () => {
  const c = await mountReplyPanelForMove({ descendant: true, sourceTopic: 'topic-a' })
  try {
    const coveringRead = deferred<Result<ReplyChainPage>>()
    c.listReplyChain.mockReturnValueOnce(coveringRead.promise)
    c.moveEvent(c.rootMessage.id, 'topic-a', 'topic-b')
    await settle()
    expect(c.replies.state.moveInvalidated).toBe(true)

    const textarea = c.host.querySelector('textarea')!
    const text = '移動の読み込み中に入力した下書き'
    textarea.value = text
    textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    await settle()
    expect(textarea.value).toBe(text)

    coveringRead.resolve(c.chainPage(11, 'topic-b'))
    await settle()
    expect(c.replies.state).toMatchObject({ moveInvalidated: false, topicId: 'topic-b' })
    expect(c.host.querySelector('textarea')?.value).toBe(text)
    expect(c.channelAdapter.reply(c.rootMessage.id, 'topic-b').composer.draft).toBe(text)
    expect(c.channelAdapter.reply(c.rootMessage.id, 'topic-a').composer.draft).toBe('')
    expect(c.channelAdapter.reply(c.rootMessage.id, null).composer.draft).toBe('')
    expect(c.channelAdapter.reply(c.anchor.id, null).composer.draft).toBe('')
  } finally {
    await c.close()
  }
})

it('ReplyPanel recovers a Reply draft after the chain moves while the panel is closed', async () => {
  const c = await mountReplyPanelForMove({ descendant: true, sourceTopic: 'topic-a' })
  try {
    const text = '移動前の返信の下書き'
    const textarea = c.host.querySelector('textarea')!
    textarea.value = text
    textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    const anotherOrganization = {
      organizationId: 'org-2', channelId: 'A', replyRootId: c.rootMessage.id, topicId: 'topic-a',
    }
    c.drafts.set(anotherOrganization, '別の組織の下書き')
    await c.dismiss()

    c.moveEvent(c.rootMessage.id, 'topic-a', 'topic-b')
    await settle()
    c.listReplyChain.mockResolvedValueOnce(c.chainPage(11, 'topic-b'))
    await c.reopen({ ...c.anchor, topic_id: 'topic-b', version: 11 })

    expect(c.host.querySelector('textarea')?.value).toBe(text)
    expect(c.channelAdapter.reply(c.rootMessage.id, 'topic-a').composer.draft).toBe('')
    expect(c.drafts.get(anotherOrganization)).toBe('別の組織の下書き')
  } finally {
    await c.close()
  }
})

it('ReplyPanel preserves the selected Topic and its Move retry while the Topic list rebuilds', async () => {
  vi.useFakeTimers()
  const c = await mountReplyPanelForMove()
  const pendingPost = deferred<Result<MoveChainResponse>>()
  const pendingList = deferred<Result<api.TopicPage>>()
  try {
    c.moveChainApi.mockReturnValueOnce(pendingPost.promise).mockResolvedValueOnce({ ok: false, kind: 'network' })
    buttonsByText(c.host, 'トピックに移動')[0].click()
    await settle()
    const dialog = c.host.querySelector('dialog:modal')!
    const submit = buttonsByText(dialog, 'トピックに移動')[0]
    expect(dialog.querySelector('select')?.value).toBe('topic-b')
    submit.click()
    await settle()

    c.listTopics.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'snapshot_expired' })
      .mockReturnValueOnce(pendingList.promise)
    const refresh = c.topics.loadList()
    await settle()
    expect(c.topics.state.list.loading).toBe(true)
    expect(dialog.querySelector('select')?.value).toBe('topic-b')
    expect(submit.disabled).toBe(true)

    pendingPost.resolve({ ok: false, kind: 'network' })
    await settle()
    expect(dialog.querySelector('select')?.value).toBe('topic-b')
    expect(buttonsByText(dialog, '再試行')).toHaveLength(1)

    pendingList.resolve(ok({
      history_generation: c.historyGeneration, as_of_seq: 11, observed_seq: 11, topics: [c.topicC, c.topicB], has_more: false,
    }))
    await refresh
    await settle()
    expect(dialog.querySelector('select')?.value).toBe('topic-b')
    buttonsByText(dialog, '再試行')[0].click()
    await settle()
    expect(c.moveChainApi).toHaveBeenCalledTimes(2)
    expect(c.moveChainApi.mock.calls[1]).toEqual(c.moveChainApi.mock.calls[0])
  } finally {
    await c.close()
  }
})

it('ReplyPanel omits the Move action when the Channel has no Topic support', async () => {
  const c = await mountReplyPanelForMove({ dm: true })
  try {
    expect(c.host.querySelector('textarea')).not.toBeNull()
    expect(buttonsByText(c.host, 'トピックに移動')).toHaveLength(0)
  } finally {
    await c.close()
  }
})

it.each(['initial chain read', 'conflict refresh followed by a destination edit'])(
  'ReplyPanel offers chain recovery in the Move dialog after a failed %s',
  async failure => {
    const initialChainError = failure === 'initial chain read'
    const c = await mountReplyPanelForMove({ initialChainError })
    try {
      buttonsByText(c.host, 'トピックに移動')[0].click()
      await settle()
      const dialog = c.host.querySelector('dialog:modal')!
      const submit = buttonsByText(dialog, 'トピックに移動')[0]
      if (!initialChainError) {
        c.moveChainApi.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
        c.listReplyChain.mockResolvedValueOnce({ ok: false, kind: 'network' })
        submit.click()
        await settle()
        const select = dialog.querySelector('select')!
        select.value = 'topic-c'
        select.dispatchEvent(new MiniDomEvent('change', { bubbles: true }))
        await settle()
      }
      expect(c.replies.state).toMatchObject({ loading: false, error: true, chainVersion: undefined })
      expect(submit.disabled).toBe(true)
      expect(dialog.textContent).not.toContain('返信のつながりを読み込んでいます…')
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('読み込めませんでした')
      buttonsByText(dialog, '再読み込み')[0].click()
      await settle()
      expect(submit.disabled).toBe(false)
      expect(buttonsByText(dialog, '再読み込み')).toHaveLength(0)
    } finally {
      await c.close()
    }
  },
)

it('ReplyPanel keeps a timed-out Move destination for retry after refresh removes it, and switches only on explicit selection', async () => {
  vi.useFakeTimers()
  const c = await mountReplyPanelForMove()
  try {
    const pendingPost = deferred<Result<MoveChainResponse>>()
    c.moveChainApi
      .mockReturnValueOnce(pendingPost.promise)
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
    buttonsByText(c.host, 'トピックに移動')[0].click()
    await settle()
    const dialog = c.host.querySelector('dialog:modal')!
    const submit = buttonsByText(dialog, 'トピックに移動')[0]
    const select = dialog.querySelector('select')!
    expect(select.value).toBe('topic-b')
    submit.click()
    await vi.advanceTimersByTimeAsync(25)
    await settle()
    expect(c.moveChainApi.mock.calls[0][2].topic_id).toBe('topic-b')
    expect(buttonsByText(dialog, '再試行')).toHaveLength(1)

    c.net.topicLists.A = ok({
      history_generation: c.historyGeneration, as_of_seq: 11, observed_seq: 11, topics: [c.topicC], has_more: false,
    })
    c.listTopics.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'snapshot_expired' })
    await c.topics.loadList()
    await settle()
    const refreshedSelect = dialog.querySelector('select')!
    expect(refreshedSelect?.options.map(option => option.value)).toEqual(['topic-c', 'topic-b'])
    expect(refreshedSelect.value).toBe('topic-b')
    expect(submit.disabled).toBe(false)

    submit.click()
    await settle()
    expect(c.moveChainApi.mock.calls[1]).toEqual(c.moveChainApi.mock.calls[0])

    refreshedSelect.value = 'topic-c'
    refreshedSelect.dispatchEvent(new MiniDomEvent('change', { bubbles: true }))
    await settle()
    submit.click()
    await settle()
    expect(c.moveChainApi.mock.calls.map(([, , body]) => body.topic_id)).toEqual(['topic-b', 'topic-b', 'topic-c'])
  } finally {
    await c.close()
  }
})

it('ReplyPanel keeps 再読み込み available after another failed chain read in the Move dialog', async () => {
  const c = await mountReplyPanelForMove()
  try {
    c.moveChainApi.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    c.listReplyChain.mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockResolvedValueOnce(c.chainPage(12))
    buttonsByText(c.host, 'トピックに移動')[0].click()
    await settle()
    const dialog = c.host.querySelector('dialog:modal')!
    const submit = buttonsByText(dialog, 'トピックに移動')[0]
    submit.click()
    await settle()

    buttonsByText(dialog, '再読み込み')[0].click()
    await settle()
    expect(submit.disabled).toBe(true)
    expect(dialog.querySelector('[role="alert"]')?.textContent ?? '').toContain('最新の状態を読み込めませんでした')
    const reload = buttonsByText(dialog, '再読み込み')[0]
    expect(reload.tabIndex).toBe(0)

    reload.click()
    await settle()
    expect(submit.disabled).toBe(false)
    expect(buttonsByText(dialog, '再読み込み')).toHaveLength(0)
  } finally {
    await c.close()
  }
})

