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
import type { SearchResultTarget } from './navigation'
import {
  buildCommandSnapshot,
  dispatchWorkspacePaletteCommand,
  type WorkspaceCommandActions,
} from './workspace-commands'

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
    history_generation: 'gen-1',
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
      history_generation: 'gen-1',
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

  it('regression: late resolution after Organization switch (close) is fenced with no stale navigation or state', async () => {
    let finishFetch!: (result: Result<MessagePage>) => void
    const access = createChannelAccess()
    const controller = createMessageLink({
      listMessages: () => new Promise<Result<MessagePage>>(resolve => { finishFetch = resolve }),
      channelUnavailable: vi.fn(),
    }, access)
    const onResolved = vi.fn()
    const listener = vi.fn()
    controller.subscribe(listener)

    const pending = controller.resolve('ch-org-a', { messageId: 'msg-a', createdSeq: 7 }, onResolved)
    expect(controller.get().status).toBe('loading')
    const callsBeforeSwitch = listener.mock.calls.length

    // Organization switch closes the old Organization's session and messageLink controller.
    controller.close()

    // Late response arrives after Organization switch.
    finishFetch(pageOf([makeMessage({ id: 'msg-a', channel_id: 'ch-org-a', created_seq: 7 })]))
    await pending

    expect(onResolved).not.toHaveBeenCalled()
    expect(listener).toHaveBeenCalledTimes(callsBeforeSwitch)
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
