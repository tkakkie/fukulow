import { mount, unmount } from 'svelte'
import { vi } from 'vitest'
import type * as api from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { createDraftStore } from './drafts'
import type { MoveChainApi } from './move-chain'
import { repliesAdapter } from './replies.svelte'
import ReplyPanel from './ReplyPanel.svelte'
import { createSession } from './session'
import type { MiniDomEnv } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import { summary } from './topic-test-helpers'
import { topicsAdapter } from './topics.svelte'

export function createMountReplyPanelForMove(dom: MiniDomEnv) {
  return async function mountReplyPanelForMove({ descendant = false, sourceTopic = null, dm = false,
    initialChainError = false, initialListError = false, topicListPage }: {
    descendant?: boolean
    sourceTopic?: string | null
    dm?: boolean
    initialChainError?: boolean
    initialListError?: boolean
    topicListPage?: api.TopicPage
  } = {}) {
    const historyGeneration = '00000000-0000-4000-8000-000000000515'
    const net = fakeNetwork()
    const base = net.options('me')
    const listTopics = vi.fn(base.topicsApi!.listTopics)
    const listReplyChain = vi.fn(base.repliesApi!.listReplyChain)
    const moveChainApi = vi.fn<MoveChainApi>()
    const drafts = createDraftStore()
    const session = createSession({
      selfId: 'me', organizationId: 'org-1', onEnded: () => {}, ...base, moveChainApi,
      topicsApi: { ...base.topicsApi!, listTopics },
      repliesApi: { listReplyChain },
      sync: { ...base.sync, drafts: drafts.scope(), requestTimeoutMs: 20 },
    })
    const topicB = summary('topic-b', 9, 1)
    const topicC = summary('topic-c', 8, 1)
    const rootMessage = { ...record(1, 'A'), topic_id: sourceTopic, version: 10 }
    const anchor = descendant
      ? { ...record(2, 'A'), reply_to: rootMessage.id, reply_root_id: rootMessage.id, topic_id: sourceTopic, version: 10 }
      : rootMessage
    const messages = descendant ? [rootMessage, anchor] : [rootMessage]
    const chainPage = (chainVersion: number, topicId = sourceTopic) => ok({
      history_generation: historyGeneration, as_of_seq: chainVersion, observed_seq: chainVersion, root_id: rootMessage.id, chain_version: chainVersion,
      messages: messages.map(message => ({ ...message, topic_id: topicId, version: chainVersion })), has_more: false,
    })
    net.timelines.A = ok({
      authors: { identities: [] },
      history_generation: historyGeneration, as_of_seq: topicListPage?.as_of_seq ?? 10, observed_seq: topicListPage?.as_of_seq ?? 10, has_more: false,
      items: topicListPage ? [] : [{ kind: 'topic', topic: topicC }],
    })
    net.topicLists.A = ok(topicListPage ?? {
      history_generation: historyGeneration, as_of_seq: 10, observed_seq: 10, topics: [topicC, topicB], has_more: true,
    })
    net.replyChains[`A:${anchor.id}`] = chainPage(10)
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('A', 'general')] }))
    await settle()
    net.subscribed('A', 10)
    await settle()
    if (initialListError) listTopics.mockResolvedValueOnce({ ok: false, kind: 'network' })
    if (!dm) await session.topics.loadList('A')
    if (initialChainError) listReplyChain.mockResolvedValueOnce({ ok: false, kind: 'network' })
    await session.replies.open('A', anchor)

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const channelAdapter = syncAdapter(session.sync).channel('A')
    const replies = repliesAdapter(session.replies, 'A', session.replyCounts, session.moveChain)
    const topics = topicsAdapter(session.topics, 'A')
    const mountPanel = (resolvedAnchor = anchor) => mount(ReplyPanel, {
      target: host as unknown as Element,
      props: { channel: channelAdapter, replies, topics: dm ? null : topics, channelId: 'A', anchorMessageId: resolvedAnchor.id, resolvedAnchor },
    })
    let instance: ReturnType<typeof mountPanel> | null = mountPanel()
    await settle()

    function moveEvent(rootId: string, source: string, destination: string) {
      net.event({
        type: 'message', kind: 'move', channel_id: 'A', seq: 11, version: 11,
        history_generation: historyGeneration, operation_id: '00000000-0000-4000-8000-000000000999',
        root_id: rootId, source_topic_id: source, destination_topic_id: destination,
      })
    }
    return {
      net, host, channelAdapter, replies, anchor, rootMessage, topicB, topicC, historyGeneration, moveChainApi, drafts,
      chainPage, listReplyChain, moveEvent, listTopics, topics,
      async dismiss() {
        if (instance) await unmount(instance)
        instance = null
        replies.dismiss()
      },
      async reopen(resolvedAnchor: typeof anchor) {
        await replies.open(resolvedAnchor)
        instance = mountPanel(resolvedAnchor)
        await settle()
      },
      async close() {
        if (instance) await unmount(instance)
        session.close()
        host.remove()
      },
    }
  }
}
