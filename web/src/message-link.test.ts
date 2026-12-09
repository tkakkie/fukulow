import { describe, expect, it, vi } from 'vitest'
import type { Message, MessagePage, Result } from './api'
import { createChannelAccess } from './channel-access'
import { buildPaletteItems } from './command-palette'
import { shouldCopyLinkFromRowKey } from './composer-keys'
import { getShortcutsForScope } from './keymap'
import {
  buildMessageLinkUrl,
  copyTextToClipboard,
  createMessageLink,
  type MessageLinkReads,
} from './message-link'
import { createNavigation, type NavigationBrowser, type SearchResultTarget } from './navigation'
import { parseNavigation, serializeNavigation, type NavigationTarget } from './navigation-url'
import type { Connection, RealtimeHandlers } from './realtime'
import { createSync } from './sync'
import {
  buildCommandSnapshot,
  dispatchWorkspacePaletteCommand,
  type WorkspaceCommandActions,
} from './workspace-commands'

const GEN_1 = '00000000-0000-4000-8000-000000000001'
const GEN_2 = '00000000-0000-4000-8000-000000000002'
const MEMBER_1 = '00000000-0000-4000-8000-000000000011'
const CH_BLOCKED = '00000000-0000-4000-8000-000000000101'
const CH_C9 = '00000000-0000-4000-8000-000000000102'
const CH_C8 = '00000000-0000-4000-8000-000000000103'
const MSG_UUID = '00000000-0000-4000-8000-000000000201'
const CM_UUID = '00000000-0000-4000-8000-000000000301'

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'msg-1',
    client_message_id: 'cm-1',
    channel_id: 'ch-1',
    sender: 'member-1',
    created_seq: 10,
    version: 10,
    created_at: '2026-01-01T00:00:00Z',
    deleted: false,
    body: 'hello',
    topic_id: null,
    reply_to: null,
    reply_root_id: null,
    mentions: [],
    history_generation: GEN_1,
    ...overrides,
  }
}

function pageOf(messages: Message[]): Result<MessagePage> {
  const seq = messages[0]?.created_seq ?? 10
  return {
    ok: true,
    data: {
      messages,
      has_more: false,
      as_of_seq: seq,
      observed_seq: seq,
      history_generation: GEN_1,
    },
  }
}

describe('buildMessageLinkUrl and copyTextToClipboard', () => {
  it('builds absolute /o/{org}/c/{channel}?m={id}&s={seq} URLs without Topic or Reply params', () => {
    expect(buildMessageLinkUrl('https://chat.example', 'org-1', 'ch-1', 'msg-1', 42))
      .toBe('https://chat.example/o/org-1/c/ch-1?m=msg-1&s=42')
  })

  it('copies text via clipboard API and returns false when missing or rejected', async () => {
    const writeText = vi.fn(async () => {})
    expect(await copyTextToClipboard('https://chat.example/o/o/c/c?m=m&s=1', { writeText })).toBe(true)
    expect(writeText).toHaveBeenCalledWith('https://chat.example/o/o/c/c?m=m&s=1')

    expect(await copyTextToClipboard('x', null)).toBe(false)
    const failing = vi.fn(async () => { throw new Error('denied') })
    expect(await copyTextToClipboard('x', { writeText: failing })).toBe(false)
  })
})

describe('createMessageLink resolution', () => {
  it('resolves main, Topic, Reply, and DM Messages via before_seq={s+1}&limit=1', async () => {
    const cases: { name: string; msg: Message; expected: SearchResultTarget }[] = [
      {
        name: 'main timeline Message',
        msg: makeMessage({ id: 'm-main', channel_id: 'ch-1', created_seq: 5, topic_id: null, reply_root_id: null }),
        expected: { channelId: 'ch-1', topicId: null, replyRootId: null, messageId: 'm-main', createdSeq: 5, source: 'link' },
      },
      {
        name: 'Topic Message',
        msg: makeMessage({ id: 'm-topic', channel_id: 'ch-1', created_seq: 8, topic_id: 'topic-1', reply_root_id: null }),
        expected: { channelId: 'ch-1', topicId: 'topic-1', replyRootId: null, messageId: 'm-topic', createdSeq: 8, source: 'link' },
      },
      {
        name: 'Reply Message',
        msg: makeMessage({ id: 'm-reply', channel_id: 'ch-1', created_seq: 12, topic_id: 'topic-1', reply_to: 'm-root', reply_root_id: 'm-root' }),
        expected: { channelId: 'ch-1', topicId: 'topic-1', replyRootId: 'm-root', messageId: 'm-reply', createdSeq: 12, source: 'link' },
      },
      {
        name: 'DM Message',
        msg: makeMessage({ id: 'm-dm', channel_id: 'dm-1', created_seq: 3, topic_id: null, reply_root_id: null }),
        expected: { channelId: 'dm-1', topicId: null, replyRootId: null, messageId: 'm-dm', createdSeq: 3, source: 'link' },
      },
    ]

    for (const c of cases) {
      const listMessages = vi.fn<MessageLinkReads['listMessages']>(async () => pageOf([c.msg]))
      const channelUnavailable = vi.fn()
      const controller = createMessageLink({ listMessages, channelUnavailable })
      const onResolved = vi.fn()

      await controller.resolve(c.msg.channel_id, { messageId: c.msg.id, createdSeq: c.msg.created_seq }, onResolved)

      expect(listMessages, c.name).toHaveBeenCalledWith(
        c.msg.channel_id,
        { before_seq: c.msg.created_seq + 1, limit: 1 },
        expect.any(AbortSignal),
      )
      expect(onResolved, c.name).toHaveBeenCalledWith(c.expected)
      expect(channelUnavailable, c.name).not.toHaveBeenCalled()
      expect(controller.get().status, c.name).toBe('idle')
      controller.close()
    }
  })

  it('shows not-found for id mismatch, deleted tombstone, absent message, and invalid seq', async () => {
    const cases: { name: string; response: Result<MessagePage>; seq: number; expectFetch: boolean }[] = [
      {
        name: 'id mismatch',
        response: pageOf([makeMessage({ id: 'other-id', created_seq: 10 })]),
        seq: 10,
        expectFetch: true,
      },
      {
        name: 'deleted tombstone',
        response: pageOf([makeMessage({ id: 'msg-1', created_seq: 10, deleted: true, body: undefined })]),
        seq: 10,
        expectFetch: true,
      },
      {
        name: 'absent message',
        response: pageOf([]),
        seq: 10,
        expectFetch: true,
      },
      {
        name: 'missing/invalid seq',
        response: pageOf([]),
        seq: 0,
        expectFetch: false,
      },
    ]

    for (const c of cases) {
      const listMessages = vi.fn<MessageLinkReads['listMessages']>(async () => c.response)
      const channelUnavailable = vi.fn()
      const controller = createMessageLink({ listMessages, channelUnavailable })
      const onResolved = vi.fn()

      await controller.resolve('ch-1', { messageId: 'msg-1', createdSeq: c.seq }, onResolved)

      expect(listMessages.mock.calls.length > 0, c.name).toBe(c.expectFetch)
      expect(onResolved, c.name).not.toHaveBeenCalled()
      expect(channelUnavailable, c.name).not.toHaveBeenCalled()
      expect(controller.get().status, c.name).toBe('not_found')
      controller.close()
    }
  })

  it('routes 403/404 to C9 and 404 organization_unavailable to C10 without revealing message state', async () => {
    // 403 (e.g. Guest without grant) -> C9
    {
      const channelUnavailable = vi.fn()
      const organizationUnavailable = vi.fn()
      const controller = createMessageLink({
        listMessages: async () => ({ ok: false, kind: 'http', status: 403, error: 'forbidden' }),
        channelUnavailable,
        organizationUnavailable,
      })
      const onResolved = vi.fn()
      await controller.resolve('ch-public', { messageId: 'msg-1', createdSeq: 5 }, onResolved)
      expect(channelUnavailable).toHaveBeenCalledWith('ch-public')
      expect(organizationUnavailable).not.toHaveBeenCalled()
      expect(onResolved).not.toHaveBeenCalled()
      expect(controller.get().status).toBe('idle')
      controller.close()
    }

    // 404 (e.g. private Channel non-member or lapsed DM) -> C9
    {
      const channelUnavailable = vi.fn()
      const organizationUnavailable = vi.fn()
      const controller = createMessageLink({
        listMessages: async () => ({ ok: false, kind: 'http', status: 404, error: 'channel_not_found' }),
        channelUnavailable,
        organizationUnavailable,
      })
      const onResolved = vi.fn()
      await controller.resolve('ch-private', { messageId: 'msg-1', createdSeq: 5 }, onResolved)
      expect(channelUnavailable).toHaveBeenCalledWith('ch-private')
      expect(organizationUnavailable).not.toHaveBeenCalled()
      expect(onResolved).not.toHaveBeenCalled()
      expect(controller.get().status).toBe('idle')
      controller.close()
    }

    // 404 organization_unavailable -> C10
    {
      const channelUnavailable = vi.fn()
      const organizationUnavailable = vi.fn()
      const controller = createMessageLink({
        listMessages: async () => ({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' }),
        channelUnavailable,
        organizationUnavailable,
      })
      const onResolved = vi.fn()
      await controller.resolve('ch-1', { messageId: 'msg-1', createdSeq: 5 }, onResolved)
      expect(organizationUnavailable).toHaveBeenCalledTimes(1)
      expect(channelUnavailable).not.toHaveBeenCalled()
      expect(onResolved).not.toHaveBeenCalled()
      expect(controller.get().status).toBe('idle')
      controller.close()
    }
  })

  it('regression: link opened after a Move lands in the new Topic', async () => {
    const movedMsg = makeMessage({
      id: 'msg-moved',
      channel_id: 'ch-1',
      created_seq: 15,
      version: 22,
      topic_id: 'topic-new',
      reply_root_id: 'root-1',
    })
    const controller = createMessageLink({
      listMessages: async () => pageOf([movedMsg]),
      channelUnavailable: vi.fn(),
    })
    const onResolved = vi.fn()

    await controller.resolve('ch-1', { messageId: 'msg-moved', createdSeq: 15 }, onResolved)

    expect(onResolved).toHaveBeenCalledWith({
      channelId: 'ch-1',
      topicId: 'topic-new',
      replyRootId: 'root-1',
      messageId: 'msg-moved',
      createdSeq: 15,
      source: 'link',
    })
    controller.close()
  })

  it('regression: link opened after Delete shows not-found', async () => {
    const deletedMsg = makeMessage({
      id: 'msg-deleted',
      channel_id: 'ch-1',
      created_seq: 15,
      version: 23,
      deleted: true,
      body: undefined,
    })
    const controller = createMessageLink({
      listMessages: async () => pageOf([deletedMsg]),
      channelUnavailable: vi.fn(),
    })
    const onResolved = vi.fn()

    await controller.resolve('ch-1', { messageId: 'msg-deleted', createdSeq: 15 }, onResolved)

    expect(onResolved).not.toHaveBeenCalled()
    expect(controller.get().status).toBe('not_found')
    controller.close()
  })

  it('direct navigation with malformed or missing m/s shows not-found without fetching', async () => {
    for (const url of [
      '/o/org-1/c/ch-1?m=only-m',
      '/o/org-1/c/ch-1?s=10',
      '/o/org-1/c/ch-1?m=msg-1&s=0',
      '/o/org-1/c/ch-1?m=bad/id&s=10',
    ]) {
      const listMessages = vi.fn<MessageLinkReads['listMessages']>(async () => pageOf([]))
      const controller = createMessageLink({ listMessages, channelUnavailable: vi.fn() })
      const onResolved = vi.fn()
      controller.sync(parseNavigation(url), onResolved)
      expect(listMessages, url).not.toHaveBeenCalled()
      expect(onResolved, url).not.toHaveBeenCalled()
      expect(controller.get().status, url).toBe('not_found')
      controller.close()
    }
  })

  it('C9: does not start reads for C9-blocked Channels and fences an in-flight read on C9 unavailability', async () => {
    // Pre-read block: C9-unavailable Channel must not trigger listMessages.
    {
      const access = createChannelAccess()
      const sync = createSync({
        selfId: MEMBER_1,
        channelAccess: access,
        api: {
          listChannelEvents: async () => ({ ok: true, data: { events: [], has_more: false, as_of_seq: 0, observed_seq: 0, history_generation: GEN_1 } }),
          listMessages: async () => pageOf([]),
          sendMessage: async () => ({ ok: false, kind: 'network' }),
        },
        connect: (): Connection => ({ send() {}, close() {} }),
      })
      await sync.start()
      await sync.watch(CH_BLOCKED)
      await sync.channelUnavailable(CH_BLOCKED)

      const listMessages = vi.fn<MessageLinkReads['listMessages']>(async () => pageOf([makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_BLOCKED })]))
      const controller = createMessageLink({ listMessages, channelUnavailable: vi.fn() }, access, sync)
      const onResolved = vi.fn()
      await controller.resolve(CH_BLOCKED, { messageId: MSG_UUID, createdSeq: 10 }, onResolved)

      expect(listMessages).not.toHaveBeenCalled()
      expect(onResolved).not.toHaveBeenCalled()
      expect(controller.get().status).toBe('idle')
      controller.close()
      await sync.close()
    }

    // In-flight read fenced when sync marks the Channel C9-unavailable while response is held.
    {
      let finishFetch!: (result: Result<MessagePage>) => void
      const access = createChannelAccess()
      const sync = createSync({
        selfId: MEMBER_1,
        channelAccess: access,
        api: {
          listChannelEvents: async () => ({ ok: true, data: { events: [], has_more: false, as_of_seq: 0, observed_seq: 0, history_generation: GEN_1 } }),
          listMessages: async () => pageOf([makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_C9, created_seq: 7, version: 7 })]),
          sendMessage: async () => ({ ok: false, kind: 'network' }),
        },
        connect: (): Connection => ({ send() {}, close() {} }),
      })
      await sync.start()
      await sync.watch(CH_C9)

      const controller = createMessageLink({
        listMessages: () => new Promise<Result<MessagePage>>(resolve => { finishFetch = resolve }),
        channelUnavailable: vi.fn(),
      }, access, sync)
      const onResolved = vi.fn()
      const pending = controller.resolve(CH_C9, { messageId: MSG_UUID, createdSeq: 7 }, onResolved)
      expect(controller.get().status).toBe('loading')

      await sync.channelUnavailable(CH_C9)
      finishFetch(pageOf([makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_C9, created_seq: 7, version: 7 })]))
      await pending

      expect(onResolved).not.toHaveBeenCalled()
      expect(controller.get().status).toBe('idle')
      controller.close()
      await sync.close()
    }

    // Completion guard directly fences C9 even when channelAccess.setUnavailable is set without a sync event.
    {
      let finishFetch!: (result: Result<MessagePage>) => void
      const access = createChannelAccess()
      const controller = createMessageLink({
        listMessages: () => new Promise<Result<MessagePage>>(resolve => { finishFetch = resolve }),
        channelUnavailable: vi.fn(),
      }, access)
      const onResolved = vi.fn()
      const pending = controller.resolve('ch-c9-direct', { messageId: 'msg-c9', createdSeq: 7 }, onResolved)
      access.setUnavailable('ch-c9-direct', true)
      finishFetch(pageOf([makeMessage({ id: 'msg-c9', channel_id: 'ch-c9-direct', created_seq: 7 })]))
      await pending

      expect(onResolved).not.toHaveBeenCalled()
      controller.close()
    }
  })

  it('C8: per-Channel clamp ignores stale read and re-resolves once while still current, without retrying on errors', async () => {
    const pendingFetches: { resolve: (result: Result<MessagePage>) => void; signal?: AbortSignal }[] = []
    let socketHandlers!: RealtimeHandlers
    const access = createChannelAccess()
    const sync = createSync({
      selfId: MEMBER_1,
      channelAccess: access,
      api: {
        listChannelEvents: async () => ({ ok: true, data: { events: [], has_more: false, as_of_seq: 10, observed_seq: 10, history_generation: GEN_1 } }),
        listMessages: async () => pageOf([makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_C8, created_seq: 10, version: 10 })]),
        sendMessage: async () => ({ ok: false, kind: 'network' }),
      },
      connect: (handlers): Connection => {
        socketHandlers = handlers
        return { send() {}, close() {} }
      },
    })
    await sync.start()
    socketHandlers.onReady()
    await sync.watch(CH_C8)
    expect(sync.get().channels[CH_C8]?.cursor).toBe(10)

    const listMessages = vi.fn<MessageLinkReads['listMessages']>(
      (_channel, _query, signal) => new Promise<Result<MessagePage>>(resolve => {
        pendingFetches.push({ resolve, signal })
      }),
    )
    const controller = createMessageLink({ listMessages, channelUnavailable: vi.fn() }, access, sync)
    const onResolved = vi.fn()
    const pending = controller.resolve(CH_C8, { messageId: MSG_UUID, createdSeq: 10 }, onResolved, false, () => true)
    expect(controller.get().status).toBe('loading')
    expect(listMessages).toHaveBeenCalledTimes(1)

    // Trigger a real C8 per-Channel clamp (subscribed caught_up_seq < cursor) while the read is held.
    socketHandlers.onEvent({ history_generation: GEN_1, type: 'subscribed', channel_id: CH_C8, caught_up_seq: 2 })
    expect(sync.get().channels[CH_C8]?.cursor).toBeNull()
    expect(pendingFetches[0].signal?.aborted).toBe(true)
    expect(listMessages).toHaveBeenCalledTimes(2)
    expect(controller.get().status).toBe('loading')

    // Stale first response must be ignored.
    pendingFetches[0].resolve(pageOf([makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_C8, created_seq: 10, version: 10, topic_id: 'old-topic' })]))
    await pending
    expect(onResolved).not.toHaveBeenCalled()
    expect(controller.get().status).toBe('loading')

    // Fresh second response resolves the link.
    pendingFetches[1].resolve(pageOf([makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_C8, created_seq: 10, version: 10, topic_id: 'new-topic' })]))
    await Promise.resolve()
    await Promise.resolve()

    expect(onResolved).toHaveBeenCalledTimes(1)
    expect(onResolved).toHaveBeenCalledWith({
      channelId: CH_C8,
      topicId: 'new-topic',
      replyRootId: null,
      messageId: MSG_UUID,
      createdSeq: 10,
      source: 'link',
    })
    expect(controller.get().status).toBe('idle')

    // If the fresh read fails with an error, it must stop in error state (no retry loop).
    const errRead = controller.resolve(CH_C8, { messageId: MSG_UUID, createdSeq: 11 }, onResolved, false, () => true)
    expect(listMessages).toHaveBeenCalledTimes(3)
    pendingFetches[2].resolve({ ok: false, kind: 'network' })
    await errRead
    expect(controller.get().status).toBe('error')
    expect(listMessages).toHaveBeenCalledTimes(3)

    controller.close()
    await sync.close()
  })

  it('C8: historyEpoch change with Session resetHistory() restarts a pending read exactly once and ignores the stale read', async () => {
    const pendingFetches: { query: Parameters<MessageLinkReads['listMessages']>[1]; resolve: (result: Result<MessagePage>) => void; signal?: AbortSignal }[] = []
    const access = createChannelAccess()
    const sync = createSync({
      selfId: MEMBER_1,
      channelAccess: access,
      api: {
        listChannelEvents: async () => ({ ok: true, data: { events: [], has_more: false, as_of_seq: 0, observed_seq: 0, history_generation: GEN_1 } }),
        listMessages: async () => pageOf([]),
        sendMessage: async () => ({ ok: false, kind: 'network' }),
      },
      connect: (): Connection => ({ send() {}, close() {} }),
    })
    await sync.start()
    sync.observeHistoryGeneration(GEN_1)

    const listMessages = vi.fn<MessageLinkReads['listMessages']>(
      (_channel, query, signal) => new Promise<Result<MessagePage>>(resolve => {
        pendingFetches.push({ query, resolve, signal })
      }),
    )
    const controller = createMessageLink({ listMessages, channelUnavailable: vi.fn() }, access, sync)
    // Mirror session.ts subscription ordering: Session subscribes after createMessageLink and calls resetHistory().
    let seenEpoch = sync.get().historyEpoch
    const stopSessionMirror = sync.subscribe(() => {
      const nextEpoch = sync.get().historyEpoch
      if (nextEpoch !== seenEpoch) {
        seenEpoch = nextEpoch
        controller.resetHistory()
      }
    })

    const onResolved = vi.fn()
    const pending = controller.resolve(CH_C8, { messageId: MSG_UUID, createdSeq: 10 }, onResolved, false, () => true)
    expect(listMessages).toHaveBeenCalledTimes(1)
    expect(pendingFetches[0].query.history_generation).toBe(GEN_1)

    // Trigger a real C8 historyEpoch change (GEN_1 -> GEN_2) while the read is held.
    sync.observeHistoryGeneration(GEN_2)
    expect(sync.get().historyEpoch).toBe(1)
    expect(pendingFetches[0].signal?.aborted).toBe(true)
    expect(listMessages).toHaveBeenCalledTimes(2)
    expect(pendingFetches[1].query.history_generation).toBe(GEN_2)
    expect(controller.get().status).toBe('loading')

    // Stale read from GEN_1 must be ignored.
    pendingFetches[0].resolve(pageOf([makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_C8, created_seq: 10, topic_id: 'stale-topic', history_generation: GEN_1 })]))
    await pending
    expect(onResolved).not.toHaveBeenCalled()
    expect(controller.get().status).toBe('loading')

    // Fresh read from GEN_2 resolves the link.
    pendingFetches[1].resolve({
      ok: true,
      data: {
        messages: [makeMessage({ id: MSG_UUID, client_message_id: CM_UUID, sender: MEMBER_1, channel_id: CH_C8, created_seq: 10, topic_id: 'fresh-topic', history_generation: GEN_2 })],
        has_more: false,
        as_of_seq: 10,
        observed_seq: 10,
        history_generation: GEN_2,
      },
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(onResolved).toHaveBeenCalledTimes(1)
    expect(onResolved).toHaveBeenCalledWith({
      channelId: CH_C8,
      topicId: 'fresh-topic',
      replyRootId: null,
      messageId: MSG_UUID,
      createdSeq: 10,
      source: 'link',
    })
    expect(controller.get().status).toBe('idle')

    stopSessionMirror()
    controller.close()
    await sync.close()
  })

  it('reopening the same link during resolution satisfies the newest revision with a single read and does not stick in loading', async () => {
    let href = '/o/org-1/c/ch-1?m=msg-1&s=7'
    let historyState: unknown = null
    const browser = {
      location: { get href() { return href } },
      history: {
        get state() { return historyState },
        pushState(value: unknown, _: string, url: string) { href = url; historyState = value },
        replaceState(value: unknown, _: string, url: string) { href = url; historyState = value },
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as NavigationBrowser
    const nav = createNavigation(browser)

    let finishFetch!: (result: Result<MessagePage>) => void
    const listMessages = vi.fn<MessageLinkReads['listMessages']>(
      () => new Promise<Result<MessagePage>>(resolve => { finishFetch = resolve }),
    )
    const controller = createMessageLink({ listMessages, channelUnavailable: vi.fn() })

    const rev1 = nav.get().revision
    const onResolvedRev1 = vi.fn()
    controller.sync(nav.get().target, onResolvedRev1, () => nav.get().revision === rev1)
    expect(listMessages).toHaveBeenCalledTimes(1)
    expect(controller.get().status).toBe('loading')

    // Reopen the exact same link while resolution is in flight, advancing the navigation revision.
    nav.openUrl(parseNavigation('/o/org-1/c/ch-1?m=msg-1&s=7')!)
    const rev2 = nav.get().revision
    expect(rev2).toBeGreaterThan(rev1)
    const onResolvedRev2 = vi.fn((result: SearchResultTarget) => {
      nav.openSearchResult('org-1', result, { replace: true })
    })
    controller.sync(nav.get().target, onResolvedRev2, () => nav.get().revision === rev2)
    // Single read preferred: no duplicate HTTP request started.
    expect(listMessages).toHaveBeenCalledTimes(1)
    expect(controller.get().status).toBe('loading')

    // Original in-flight response arrives and satisfies the newest revision.
    finishFetch(pageOf([makeMessage({ id: 'msg-1', channel_id: 'ch-1', created_seq: 7, topic_id: 'topic-1' })]))
    await Promise.resolve()
    await Promise.resolve()

    expect(onResolvedRev1).not.toHaveBeenCalled()
    expect(onResolvedRev2).toHaveBeenCalledTimes(1)
    expect(onResolvedRev2).toHaveBeenCalledWith({
      channelId: 'ch-1',
      topicId: 'topic-1',
      replyRootId: null,
      messageId: 'msg-1',
      createdSeq: 7,
      source: 'link',
    })
    expect(controller.get().status).toBe('idle')
    controller.close()
    nav.destroy()
  })

  it('reopening the same link after the old read settles before the deferred effect runs starts a fresh read and resolves', async () => {
    let href = '/o/org-1/c/ch-1?m=msg-1&s=7'
    let historyState: unknown = null
    const browser = {
      location: { get href() { return href } },
      history: {
        get state() { return historyState },
        pushState(value: unknown, _: string, url: string) { href = url; historyState = value },
        replaceState(value: unknown, _: string, url: string) { href = url; historyState = value },
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as NavigationBrowser
    const nav = createNavigation(browser)

    const pendingFetches: ((result: Result<MessagePage>) => void)[] = []
    const listMessages = vi.fn<MessageLinkReads['listMessages']>(
      () => new Promise<Result<MessagePage>>(resolve => { pendingFetches.push(resolve) }),
    )
    const controller = createMessageLink({ listMessages, channelUnavailable: vi.fn() })

    const rev1 = nav.get().revision
    const onResolvedRev1 = vi.fn()
    controller.sync(nav.get().target, onResolvedRev1, () => nav.get().revision === rev1)
    expect(listMessages).toHaveBeenCalledTimes(1)
    expect(controller.get().status).toBe('loading')

    // Reopen the exact same link, advancing the revision before the deferred effect runs.
    nav.openUrl(parseNavigation('/o/org-1/c/ch-1?m=msg-1&s=7')!)
    const rev2 = nav.get().revision
    expect(rev2).toBeGreaterThan(rev1)

    // Old read settles before the deferred navigation effect runs for rev2.
    pendingFetches[0](pageOf([makeMessage({ id: 'msg-1', channel_id: 'ch-1', created_seq: 7, topic_id: 'topic-1' })]))
    await Promise.resolve()
    await Promise.resolve()
    expect(onResolvedRev1).not.toHaveBeenCalled()

    // Deferred effect now runs for rev2; must start a fresh read rather than attaching to the settled read.
    const onResolvedRev2 = vi.fn((result: SearchResultTarget) => {
      nav.openSearchResult('org-1', result, { replace: true })
    })
    controller.sync(nav.get().target, onResolvedRev2, () => nav.get().revision === rev2)
    expect(listMessages).toHaveBeenCalledTimes(2)
    expect(controller.get().status).toBe('loading')

    // Fresh read settles and resolves rev2.
    pendingFetches[1](pageOf([makeMessage({ id: 'msg-1', channel_id: 'ch-1', created_seq: 7, topic_id: 'topic-1' })]))
    await Promise.resolve()
    await Promise.resolve()

    expect(onResolvedRev1).not.toHaveBeenCalled()
    expect(onResolvedRev2).toHaveBeenCalledTimes(1)
    expect(onResolvedRev2).toHaveBeenCalledWith({
      channelId: 'ch-1',
      topicId: 'topic-1',
      replyRootId: null,
      messageId: 'msg-1',
      createdSeq: 7,
      source: 'link',
    })
    expect(controller.get().status).toBe('idle')
    controller.close()
    nav.destroy()
  })

  it('fences a late completion that lands after a History change before the deferred sync effect runs', async () => {
    let href = '/o/org-1/c/ch-1?m=msg-1&s=7'
    const calls: string[] = []
    let historyState: unknown = null
    const browser = {
      location: { get href() { return href } },
      history: {
        get state() { return historyState },
        pushState(value: unknown, _: string, url: string) { calls.push('push'); href = url; historyState = value },
        replaceState(value: unknown, _: string, url: string) { calls.push('replace'); href = url; historyState = value },
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as NavigationBrowser
    const nav = createNavigation(browser)

    let finishFetch!: (result: Result<MessagePage>) => void
    const controller = createMessageLink({
      listMessages: () => new Promise<Result<MessagePage>>(resolve => { finishFetch = resolve }),
      channelUnavailable: vi.fn(),
    })

    const startRevision = nav.get().revision
    const isCurrentRevision = () => nav.get().revision === startRevision
    const onResolved = vi.fn((result: SearchResultTarget) => {
      nav.openSearchResult('org-1', result, { replace: true })
    })
    controller.sync(nav.get().target, onResolved, isCurrentRevision)
    expect(controller.get().status).toBe('loading')

    // History changes synchronously (e.g. user navigates to ch-2), before a deferred $effect can re-sync controller.
    nav.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'ch-2' })
    expect(calls).toEqual(['push'])

    // Held response resolves before the deferred effect runs.
    finishFetch(pageOf([makeMessage({ id: 'msg-1', channel_id: 'ch-1', created_seq: 7 })]))
    await Promise.resolve()
    await Promise.resolve()

    expect(onResolved).not.toHaveBeenCalled()
    expect(calls).toEqual(['push'])
    expect(nav.get().target).toEqual<NavigationTarget>({
      organizationId: 'org-1',
      channelId: 'ch-2',
      topicId: null,
      panel: null,
    })
    expect(serializeNavigation(nav.get().target!)).toBe('/o/org-1/c/ch-2')
    controller.close()
    nav.destroy()
  })

  it('copyLink runs clipboard write in controller and fences announcement/dialog across navigation and close', async () => {
    // 1. Success while current -> announces and keeps dialog closed.
    {
      const controller = createMessageLink({ listMessages: async () => pageOf([]), channelUnavailable: vi.fn() })
      const onCopied = vi.fn()
      const outcome = await controller.copyLink({
        origin: 'https://chat.example',
        organizationId: 'org-1',
        channelId: 'ch-1',
        messageId: 'm1',
        createdSeq: 5,
        onCopied,
        clipboard: { writeText: async () => {} },
      })
      expect(outcome).toBe('copied')
      expect(onCopied).toHaveBeenCalledTimes(1)
      expect(controller.getCopyDialog()).toBeNull()
      controller.close()
    }

    // 2. Failure while current -> opens fallback dialog with URL and dismissCopyDialog clears it.
    {
      const controller = createMessageLink({ listMessages: async () => pageOf([]), channelUnavailable: vi.fn() })
      const onCopied = vi.fn()
      const outcome = await controller.copyLink({
        origin: 'https://chat.example',
        organizationId: 'org-1',
        channelId: 'ch-1',
        messageId: 'm1',
        createdSeq: 5,
        onCopied,
        clipboard: { writeText: async () => { throw new Error('clipboard write denied') } },
      })
      expect(outcome).toBe('fallback')
      expect(onCopied).not.toHaveBeenCalled()
      expect(controller.getCopyDialog()?.url).toBe('https://chat.example/o/org-1/c/ch-1?m=m1&s=5')
      controller.dismissCopyDialog()
      expect(controller.getCopyDialog()).toBeNull()
      controller.close()
    }

    // 3. Navigation change while clipboard write is in flight -> fences both announcement and fallback dialog.
    {
      let resolveCopy!: () => void
      let rejectCopy!: (err: Error) => void
      let current = true
      const controller = createMessageLink({ listMessages: async () => pageOf([]), channelUnavailable: vi.fn() })
      const onCopied = vi.fn()

      const p1 = controller.copyLink({
        origin: 'https://chat.example',
        organizationId: 'org-1',
        channelId: 'ch-1',
        messageId: 'm1',
        createdSeq: 5,
        isCurrent: () => current,
        onCopied,
        clipboard: { writeText: () => new Promise<void>(r => { resolveCopy = r }) },
      })
      current = false
      resolveCopy()
      expect(await p1).toBe('ignored')
      expect(onCopied).not.toHaveBeenCalled()

      current = true
      const p2 = controller.copyLink({
        origin: 'https://chat.example',
        organizationId: 'org-1',
        channelId: 'ch-1',
        messageId: 'm1',
        createdSeq: 5,
        isCurrent: () => current,
        onCopied,
        clipboard: { writeText: () => new Promise<void>((_, rej) => { rejectCopy = rej }) },
      })
      current = false
      rejectCopy(new Error('blocked'))
      expect(await p2).toBe('ignored')
      expect(controller.getCopyDialog()).toBeNull()
      controller.close()
    }

    // 4. Organization switch / Session close while clipboard write is in flight -> fences result.
    {
      let rejectCopy!: (err: Error) => void
      const controller = createMessageLink({ listMessages: async () => pageOf([]), channelUnavailable: vi.fn() })
      const onCopied = vi.fn()
      const pending = controller.copyLink({
        origin: 'https://chat.example',
        organizationId: 'org-1',
        channelId: 'ch-1',
        messageId: 'm1',
        createdSeq: 5,
        onCopied,
        clipboard: { writeText: () => new Promise<void>((_, rej) => { rejectCopy = rej }) },
      })
      controller.close()
      rejectCopy(new Error('blocked'))
      expect(await pending).toBe('ignored')
      expect(onCopied).not.toHaveBeenCalled()
      expect(controller.getCopyDialog()).toBeNull()
    }
  })
})

describe('Message link shortcut and command palette entry', () => {
  it('L shortcut has no conflict in message-row scope and ignores modified keys like Cmd+L / Ctrl+L', () => {
    const rowShortcuts = getShortcutsForScope('message-row', { messageWritesEnabled: true })
    const lMatches = rowShortcuts.filter(s => s.chords.some(c => c.key.toLowerCase() === 'l' && !c.mod && !c.alt && !c.shift))
    expect(lMatches.map(s => s.id)).toEqual(['message-copy-link'])

    expect(shouldCopyLinkFromRowKey({ key: 'l' })).toBe(true)
    expect(shouldCopyLinkFromRowKey({ key: 'L' })).toBe(true)
    expect(shouldCopyLinkFromRowKey({ key: 'l', metaKey: true })).toBe(false)
    expect(shouldCopyLinkFromRowKey({ key: 'l', ctrlKey: true })).toBe(false)
    expect(shouldCopyLinkFromRowKey({ key: 'l', altKey: true })).toBe(false)
  })

  it('offers and dispatches the copy-message-link palette entry only when a message row is available', () => {
    const baseInput = {
      channels: [],
      topics: [],
      panelOpen: false,
      platform: 'mac' as const,
    }
    const unavailableItems = buildPaletteItems({
      ...baseInput,
      availability: { togglePanel: false, copyMessageLink: false, navPrev: false, navNext: false, navPrevUnread: false, navNextUnread: false },
    })
    expect(unavailableItems.some(i => i.command.kind === 'copy-message-link')).toBe(false)

    const availableItems = buildPaletteItems({
      ...baseInput,
      availability: { togglePanel: false, copyMessageLink: true, navPrev: false, navNext: false, navPrevUnread: false, navNextUnread: false },
    })
    const entry = availableItems.find(i => i.command.kind === 'copy-message-link')
    expect(entry).toMatchObject({ group: 'action', label: 'メッセージのリンクをコピー', shortcut: 'L' })

    const snapshot = buildCommandSnapshot({
      organizationUnavailable: false,
      routeChannelId: 'ch-1',
      selectedId: 'ch-1',
      routeTopicId: null,
      channels: [{ id: 'ch-1', name: 'general' }],
      collapsedSections: {},
      canTogglePanel: false,
      canCopyMessageLink: true,
      panelOpen: false,
      platform: 'mac',
    })
    const copyMessageLink = vi.fn()
    const actions: WorkspaceCommandActions = {
      openPalette: vi.fn(),
      closePalette: vi.fn(),
      openShortcuts: vi.fn(),
      copyMessageLink,
      togglePanel: vi.fn(),
      closePanel: vi.fn(),
      closeDrawer: vi.fn(),
      closeSearch: vi.fn(),
      focusComposer: vi.fn(),
      selectChannel: vi.fn(),
      selectTopic: vi.fn(),
    }
    expect(dispatchWorkspacePaletteCommand({ kind: 'copy-message-link' }, snapshot, actions)).toBe(true)
    expect(copyMessageLink).toHaveBeenCalledTimes(1)
  })
})
