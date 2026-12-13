import { replyPage } from './topic-test-helpers'
import { flushSync, tick } from 'svelte'
import type {
  Channel,
  ClientMessage,
  MarkReadRequest,
  Message,
  MessagePage,
  ReadPosition,
  ReplyChainPage,
  Result,
  SendMessageRequest,
  ServerEvent,
  TimelineItem,
  TimelinePage,
  TopicPage,
  TopicSummary,
  TopicSummaryResponse,
  UnreadChannel,
} from './api'
import type { RealtimeHandlers } from './realtime'
import { record } from './protocol-test-helpers'
import type { SessionOptions } from './session'
import type { UnreadScope } from './unread'

export { record }
export const channel = (id: string, name = id): Channel => ({ id, kind: 'channel', archived: false, name, visibility: 'public', capabilities: { can_add_members: { allowed: false }, can_remove_members: { allowed: false }, can_manage_managers: { allowed: false }, can_leave: { allowed: true }, can_rename: { allowed: false }, can_archive: { allowed: false } } })
export const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve() }

/** Lets pending promises finish, then applies Svelte's pending effects. */
export async function settle() {
  await flush()
  flushSync()
  await tick()
}

/**
 * Runs `read` inside an effect, like a mounted component would. `values` holds every result in order;
 * `unmount()` destroys the effect (the last observer), which releases the adapter's listener after a tick.
 */
export async function mount<T>(read: () => T) {
  const values: T[] = []
  const stop = $effect.root(() => {
    $effect(() => { values.push(read()) })
  })
  await tick() // the first run of a root's effects is a microtask
  return {
    values,
    get last() { return values.at(-1) as T },
    async unmount() {
      stop()
      await tick()
    },
  }
}

export type Deferred<T> = { resolve: (value: T) => void }
const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

export type FakeSocket = RealtimeHandlers & { sent: ClientMessage[]; closed: boolean }

/** Fake transports for one test: sockets that record controls, history pages, and sends/lists held until resolved. */
export function fakeNetwork() {
  const sockets: FakeSocket[] = []
  const history: { channel: string; query?: { after_seq?: number; before_seq?: number } }[] = []
  // トピック history reads, kept apart from `history` so tests asserting the main timeline's reads are unaffected.
  const topicHistory: { channel: string; topic: string; beforeSeq?: number }[] = []
  const pages: Record<string, Result<MessagePage>> = {}
  const timelines: Record<string, Result<TimelinePage>> = {}
  const topicLists: Record<string, Result<TopicPage>> = {}
  const topicSummaries: Record<string, Result<TopicSummaryResponse>> = {}
  const topicMessages: Record<string, Result<MessagePage>> = {}
  const replyCountPages: Record<string, import('./api').ReplyCountPage> = {}
  const replyChains: Record<string, Result<ReplyChainPage>> = {}
  const replyHistory: { channel: string; anchor: string; query?: { after_seq?: number; limit?: number } }[] = []
  const sends: ({ channel: string; body: SendMessageRequest } & Deferred<Result<Message>>)[] = []
  const lists: Deferred<Result<{ history_generation: string;  channels: Channel[] }>>[] = []
  const creates: ({ name: string } & Deferred<Result<Channel>>)[] = []
  const caughtUp: Record<string, number> = {}
  const unreadChannels: Record<string, UnreadChannel> = {}
  let unreadListResult: Result<{ history_generation: string;  channels: UnreadChannel[] }> | null = null
  const markReads: { scope: UnreadScope; body: MarkReadRequest }[] = []
  const markReadResults: Record<string, Result<ReadPosition>> = {}
  const pendingMarkReads: ({ scope: UnreadScope; body: MarkReadRequest } & Deferred<Result<ReadPosition>>)[] = []
  let holdMarkReads = false
  let ids = 0
  function toTimelinePage(page: MessagePage, channelId?: string): TimelinePage {
    const byTopic = new Map<string, TopicSummary>()
    const items: TimelineItem[] = []
    for (const m of page.messages) {
      if (m.topic_id === null) {
        items.push({ kind: 'message', message: m })
      } else {
        const prev = byTopic.get(m.topic_id)
        byTopic.set(m.topic_id, {
          mention_unread_count: 0,
          id: m.topic_id,
          name: prev?.name ?? m.topic_id,
          first_seq: prev?.first_seq ?? m.created_seq,
          last_seq: m.created_seq,
          message_count: (prev?.message_count ?? 0) + 1,
          latest_message: m,
          read_seq: m.created_seq,
          unread_count: 0,
        })
      }
    }
    for (const topic of byTopic.values()) items.push({ kind: 'topic', topic })
    items.sort((a, b) => (a.kind === 'message' ? a.message.created_seq : a.topic.last_seq) - (b.kind === 'message' ? b.message.created_seq : b.topic.last_seq))
    const asOfSeq = Math.max(channelId ? (caughtUp[channelId] ?? 0) : 0, page.messages.at(-1)?.created_seq ?? 0)
    return { authors: { identities: [] }, history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: asOfSeq,
      observed_seq: Math.max(asOfSeq, page.observed_seq),
      has_more: page.has_more,
      items,
    }
  }
  function defaultUnreadChannel(id: string): UnreadChannel {
    const tl = timelines[id]
    const page = pages[id]
    const maxSeq = Math.max(
      caughtUp[id] ?? 0,
      tl?.ok ? tl.data.as_of_seq : 0,
      page?.ok ? (page.data.messages.at(-1)?.created_seq ?? 0) : 0,
    )
    return { history_generation: '00000000-0000-4000-8000-000000000515',
      mention_unread_count: 0, main_mention_unread_count: 0,
      id,
      kind: 'channel', archived: false,
      name: id,
      visibility: 'public',
      capabilities: {
        can_add_members: { allowed: false },
        can_remove_members: { allowed: false },
        can_manage_managers: { allowed: false },
        can_leave: { allowed: true }, can_rename: { allowed: false }, can_archive: { allowed: false },
      },
      as_of_seq: maxSeq,
      read_seq: maxSeq,
      unread_count: 0,
      main_unread_count: 0,
    }
  }
  const options = (selfId = 'me'): Pick<SessionOptions, 'channelsApi' | 'topicsApi' | 'repliesApi' | 'replyCountsApi' | 'unreadApi' | 'sectionsApi' | 'sync'> => ({
    channelsApi: {
      listChannels() {
        const d = deferred<Result<{ history_generation: string;  channels: Channel[] }>>()
        lists.push(d)
        return d.promise
      },
      createChannel(body) {
        const d = deferred<Result<Channel>>()
        creates.push({ name: body.name, resolve: d.resolve })
        return d.promise
      },
    },
    topicsApi: {
      async listTimeline(channel, query) {
        history.push({ channel, query: query?.before_position !== undefined ? { before_seq: query.before_position } : undefined })
        if (timelines[channel]) return timelines[channel]
        const page = pages[channel] ?? { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 0, observed_seq: 0,  messages: [], has_more: false } }
        return page.ok ? { ok: true, data: toTimelinePage(page.data, channel) } : page
      },
      async listTopics(channel) {
        if (topicLists[channel]) return topicLists[channel]
        const page = pages[channel]
        if (page && !page.ok) return page
        const tl = toTimelinePage(page?.data ?? { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 0, observed_seq: 0,  messages: [], has_more: false }, channel)
        return {
          ok: true,
          data: { history_generation: '00000000-0000-4000-8000-000000000515',
            as_of_seq: tl.as_of_seq,
            observed_seq: tl.observed_seq,
            has_more: false,
            topics: tl.items.flatMap(i => (i.kind === 'topic' ? [i.topic] : [])),
          },
        }
      },
      async getTopicSummary(channel, topic) {
        const custom = topicSummaries[`${channel}:${topic}`]
        if (custom) return custom
        const page = pages[channel]
        if (page && !page.ok) return page
        const tl = toTimelinePage(page?.data ?? { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 0, observed_seq: 0,  messages: [], has_more: false }, channel)
        const found = tl.items.find(i => i.kind === 'topic' && i.topic.id === topic)
        if (found?.kind === 'topic') return { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: tl.as_of_seq, observed_seq: tl.observed_seq, topic: found.topic } }
        return { ok: false, kind: 'http', status: 404, error: 'topic_not_found' }
      },
      async listTopicMessages(channel, topic, query) {
        topicHistory.push({ channel, topic, ...(query?.before_seq !== undefined ? { beforeSeq: query.before_seq } : {}) })
        const custom = topicMessages[`${channel}:${topic}`]
        if (custom) return custom
        const page = pages[channel]
        if (page && !page.ok) return page
        const messages = (page?.data.messages ?? []).filter(m => m.topic_id === topic)
        const asOfSeq = messages.at(-1)?.created_seq ?? 0
        return {
          ok: true,
          data: { history_generation: '00000000-0000-4000-8000-000000000515',
            as_of_seq: asOfSeq,
            observed_seq: Math.max(asOfSeq, page?.data.observed_seq ?? 0),
            messages,
            has_more: false,
          },
        }
      },
    },
    replyCountsApi: async (channel, body) => ok(replyCountPages[channel] ?? {
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: caughtUp[channel] ?? 0,
      counts: body.ids.map(id => ({ message_id: id, root_id: id, reply_count: 0 })),
    }),
    repliesApi: {
      async listReplyChain(channel, anchor, query) {
        replyHistory.push({ channel, anchor, query })
        const custom =
          replyChains[`${channel}:${anchor}:${query?.after_seq ?? 'initial'}`] ?? replyChains[`${channel}:${anchor}`]
        if (custom) return custom
        const page = pages[channel]
        if (page && !page.ok) return page
        const all = page?.data.messages ?? []
        const byId = new Map(all.map(m => [m.id, m]))
        let root = byId.get(anchor)
        if (!root) return { ok: false, kind: 'http', status: 404, error: 'reply_chain_not_found' }
        while (root.reply_to && byId.has(root.reply_to)) root = byId.get(root.reply_to)!
        const chainIds = new Set<string>([root.id])
        const messages: Message[] = []
        for (const m of all) {
          if (m.id === root.id || m.reply_root_id === root.id || (m.reply_to !== null && chainIds.has(m.reply_to))) {
            chainIds.add(m.id)
            if (query?.after_seq === undefined || m.created_seq > query.after_seq) messages.push(m)
          }
        }
        const asOfSeq = messages.at(-1)?.created_seq ?? 0
        return { ok: true, data: replyPage({ history_generation: '00000000-0000-4000-8000-000000000515',
          as_of_seq: asOfSeq, observed_seq: asOfSeq, root_id: root.id, messages, has_more: false }) }
      },
    },
    unreadApi: {
      async listChannels() {
        if (unreadListResult) return unreadListResult
        const idsSet = new Set([
          ...Object.keys(unreadChannels),
          ...Object.keys(pages),
          ...Object.keys(timelines),
          ...Object.keys(caughtUp),
        ])
        const rows = [...idsSet].map(id => unreadChannels[id] ?? defaultUnreadChannel(id))
        return { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', channels: rows } }
      },
      markRead(scope, body) {
        markReads.push({ scope, body })
        if (holdMarkReads) {
          const d = deferred<Result<ReadPosition>>()
          pendingMarkReads.push({ scope, body, resolve: d.resolve })
          return d.promise
        }
        const key = `${scope.channel}:${scope.topicId ?? ''}`
        if (markReadResults[key]) return Promise.resolve(markReadResults[key])
        const row = unreadChannels[scope.channel]
        if (row) {
          if (scope.topicId === null) {
            row.read_seq = Math.max(row.read_seq, body.read_seq)
          } else {
            const summaryRes = topicSummaries[`${scope.channel}:${scope.topicId}`]
            if (summaryRes?.ok && body.read_seq >= summaryRes.data.topic.last_seq) {
              const cleared = summaryRes.data.topic.unread_count
              summaryRes.data.topic.read_seq = Math.max(summaryRes.data.topic.read_seq, body.read_seq)
              summaryRes.data.topic.unread_count = 0
              row.unread_count = Math.max(0, row.unread_count - cleared)
            }
          }
        }
        return Promise.resolve({ ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', read_seq: body.read_seq } })
      },
      async getTopicSummary(channel, topic) {
        const custom = topicSummaries[`${channel}:${topic}`]
        if (custom) return custom
        const page = pages[channel]
        if (page && !page.ok) return page
        const tl = toTimelinePage(page?.data ?? { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 0, observed_seq: 0,  messages: [], has_more: false }, channel)
        const found = tl.items.find(i => i.kind === 'topic' && i.topic.id === topic)
        if (found?.kind === 'topic') return { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: tl.as_of_seq, observed_seq: tl.observed_seq, topic: found.topic } }
        return { ok: false, kind: 'http', status: 404, error: 'topic_not_found' }
      },
    },
    sectionsApi: {
      async layout() {
        const ids = [...new Set([
          ...Object.keys(unreadChannels),
          ...Object.keys(pages),
          ...Object.keys(timelines),
          ...Object.keys(caughtUp),
        ])]
        return { ok: true, data: { generation: '0', sections: [], muted_channel_ids: [], other_channel_ids: ids } }
      },
      async placement() { return { ok: true, data: { generation: '0', section_id: null } } },
      async create(body) { return { ok: true, data: { id: body.id, generation: '1' } } },
      async rename() { return { ok: true, data: undefined } },
      async reorder() { return { ok: true, data: undefined } },
      async moveChannel() { return { ok: true, data: undefined } },
      async reorderChannels() { return { ok: true, data: undefined } },
      async setChannelMuted() { return { ok: true, data: undefined } },
      async delete() { return { ok: true, data: undefined } },
    },
    sync: {
      newId: () => `${selfId}-c${++ids}`,
      api: {
        async listChannelEvents(channel, query) {
          history.push({ channel, query })
          const page = pages[channel]
          return !page || page.ok ? { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', events: (page?.data.messages ?? []).map(message => ({ type: 'message', seq: message.created_seq, kind: 'create', message })), has_more: page?.data.has_more ?? false } } : page
        },
        async listMessages(channel, query) {
          history.push({ channel, query })
          return pages[channel] ?? { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 0, observed_seq: 0,  messages: [], has_more: false } }
        },
        sendMessage(channel, body) {
          const d = deferred<Result<Message>>()
          sends.push({ channel, body, resolve: d.resolve })
          return d.promise
        },
      },
      connect(handlers) {
        const socket: FakeSocket = { ...handlers, sent: [], closed: false }
        sockets.push(socket)
        return { send: m => { socket.sent.push(m) }, close: () => { socket.closed = true } }
      },
    },
  })
  return {
    sockets,
    history,
    topicHistory,
    pages,
    timelines,
    topicLists,
    topicSummaries,
    topicMessages,
    replyChains, replyCountPages,
    replyHistory,
    sends,
    lists,
    creates,
    unreadChannels,
    get unreadListResult() {
      return unreadListResult
    },
    set unreadListResult(v: Result<{ history_generation: string;  channels: UnreadChannel[] }> | null) {
      unreadListResult = v
    },
    markReads,
    markReadResults,
    pendingMarkReads,
    get holdMarkReads() {
      return holdMarkReads
    },
    set holdMarkReads(v: boolean) {
      holdMarkReads = v
    },
    options,
    get socket() { return sockets.at(-1)! },
    event: (e: ServerEvent) => sockets.at(-1)!.onEvent(e),
    subscribed: (channel: string, caught_up_seq: number) => {
      caughtUp[channel] = Math.max(caughtUp[channel] ?? 0, caught_up_seq)
      sockets.at(-1)!.onEvent({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: channel, caught_up_seq })
    },
    subscribeCount: (channel: string) =>
      sockets.flatMap(s => s.sent).filter(m => m.type === 'subscribe' && m.channel_id === channel).length,
  }
}
export type FakeNetwork = ReturnType<typeof fakeNetwork>

export const ok = <T>(data: T): Result<T> => ({ ok: true, data })
export const sentBy = (selfId: string, seq: number, clientMessageId: string, body: string, channelId = 'A'): Message =>
  ({ ...record(seq, channelId), sender: selfId, client_message_id: clientMessageId, body })
