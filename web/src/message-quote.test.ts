import { describe, expect, it, vi } from 'vitest'
import { buildPaletteItems } from './command-palette'
import { shouldQuoteFromRowKey } from './composer-keys'
import { getShortcutsForScope } from './keymap'
import { formatShortcut } from './keymap-format'
import { tokenizeMessageBody } from './message-format'
import {
  formatQuotedMessage,
  insertQuoteAtCaret,
  neutralizeMentionTokens,
} from './message-quote'
import {
  applyQuoteToComposer,
  matchesPaletteQuoteView,
  type PaletteQuoteView,
} from './message-quote-composer'
import {
  buildCommandSnapshot,
  dispatchWorkspacePaletteCommand,
  type WorkspaceCommandActions,
} from './workspace-commands'

const ORIGIN = 'https://chat.example.invalid'
const ORG_ID = '00000000-0000-4000-8000-000000000101'
const CHANNEL_ID = '00000000-0000-4000-8000-000000000202'
const MESSAGE_ID = '00000000-0000-4000-8000-000000000303'
const MEMBER_1 = '00000000-0000-4000-8000-000000000001'
const MEMBER_2 = '00000000-0000-4000-8000-000000000002'
const EXPECTED_LINK = `${ORIGIN}/o/${ORG_ID}/c/${CHANNEL_ID}?m=${MESSAGE_ID}&s=42`

describe('message-quote: formatting and Mention neutralization (#1553)', () => {
  it('prefixes single and multi-line bodies with "> ", appends the Message link and an empty line', () => {
    const out = formatQuotedMessage({
      body: '1行目\n2行目\n3行目',
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(out).toBe(`> 1行目\n> 2行目\n> 3行目\n${EXPECTED_LINK}\n\n`)
  })

  it('normalizes CRLF and lone CR line endings before prefixing', () => {
    const out = formatQuotedMessage({
      body: 'first\r\nsecond\rthird',
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(out).toBe(`> first\n> second\n> third\n${EXPECTED_LINK}\n\n`)
  })

  it('prefixes empty lines and empty bodies with "> " so the quote stays one block', () => {
    const withEmptyLines = formatQuotedMessage({
      body: '前\n\n後',
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(withEmptyLines).toBe(`> 前\n> \n> 後\n${EXPECTED_LINK}\n\n`)

    const blocks = tokenizeMessageBody(withEmptyLines, [], false, 'quote-check')
    expect(blocks[0]?.type).toBe('quote')
    expect(blocks[1]?.type).toBe('line')

    const emptyBody = formatQuotedMessage({
      body: '',
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(emptyBody).toBe(`> \n${EXPECTED_LINK}\n\n`)
  })

  it('prefixes bodies that already start with "> " as nested quoted lines', () => {
    const out = formatQuotedMessage({
      body: '> 元の引用\nコメント',
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(out).toBe(`> > 元の引用\n> コメント\n${EXPECTED_LINK}\n\n`)
  })

  it('neutralizes accepted and unknown Mention tokens to plain text so no @{member:…} survives', () => {
    const resolveMentionName = vi.fn((id: string, fallback: string) =>
      id === MEMBER_1 ? '田中 美咲' : fallback,
    )
    const out = formatQuotedMessage({
      body: `こんにちは @{member:${MEMBER_1}} と @{member:${MEMBER_2}}`,
      mentions: [{ member_id: MEMBER_1, name: '旧名' }],
      resolveMentionName,
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(out).toBe(`> こんにちは @田中 美咲 と @メンバー\n${EXPECTED_LINK}\n\n`)
    expect(out).not.toContain('@{member:')
    // Only accepted Mention IDs consult resolveMentionName.
    expect(resolveMentionName).toHaveBeenCalledTimes(1)
    expect(resolveMentionName).toHaveBeenCalledWith(MEMBER_1, '旧名', [{ member_id: MEMBER_1, name: '旧名' }])
  })

  it('neutralizes Mention tokens even if a display name itself contains @{member:…}', () => {
    const text = neutralizeMentionTokens(
      `hello @{member:${MEMBER_1}}`,
      [{ member_id: MEMBER_1, name: `偽装 @{member:${MEMBER_2}}` }],
    )
    expect(text).toBe('hello @偽装 @メンバー')
    expect(text).not.toContain('@{member:')
  })

  it('neutralizes a display name of {member:<uuid>} that becomes a live token after prepending @', () => {
    const serverTokenPattern = /@\{member:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}/
    const rawName = `{member:${MEMBER_2}}`
    const neutralized = neutralizeMentionTokens(
      `hello @{member:${MEMBER_1}}`,
      [{ member_id: MEMBER_1, name: rawName }],
    )
    expect(neutralized).toBe('hello @メンバー')
    expect(serverTokenPattern.test(neutralized)).toBe(false)

    const formatted = formatQuotedMessage({
      body: `hello @{member:${MEMBER_1}}`,
      mentions: [{ member_id: MEMBER_1, name: rawName }],
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(formatted).toBe(`> hello @メンバー\n${EXPECTED_LINK}\n\n`)
    expect(serverTokenPattern.test(formatted)).toBe(false)
  })

  it('neutralizes display names that combine with surrounding outer braces or UUID suffixes', () => {
    const serverTokenPattern = /@\{member:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}/

    // Display name omits closing brace and combines with a trailing `}` in a malformed outer token.
    const braceCombined = neutralizeMentionTokens(
      `check @{member:${MEMBER_1}}}`,
      [{ member_id: MEMBER_1, name: `{member:${MEMBER_2}` }],
    )
    expect(braceCombined).toBe('check @メンバー')
    expect(serverTokenPattern.test(braceCombined)).toBe(false)

    // Display name supplies `{member:<prefix>` and outer text supplies `<suffix>}`.
    const splitCombined = formatQuotedMessage({
      body: `check @{member:${MEMBER_1}}${MEMBER_2.slice(24)}}`,
      mentions: [{ member_id: MEMBER_1, name: `{member:${MEMBER_2.slice(0, 24)}` }],
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(splitCombined).toBe(`> check @メンバー\n${EXPECTED_LINK}\n\n`)
    expect(serverTokenPattern.test(splitCombined)).toBe(false)
  })

  it('does not add any automatic Mention of the quoted author', () => {
    const out = formatQuotedMessage({
      body: '通常の本文',
      mentions: [],
      origin: ORIGIN,
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      messageId: MESSAGE_ID,
      createdSeq: 42,
    })
    expect(out).toBe(`> 通常の本文\n${EXPECTED_LINK}\n\n`)
    expect(out).not.toContain('@')
  })
})

describe('message-quote: caret insertion and fenced Composer application (#1553)', () => {
  const quote = `> 本文\n${EXPECTED_LINK}\n\n`

  it('inserts into an empty draft and places caret at the end', () => {
    expect(insertQuoteAtCaret('', quote, 0)).toEqual({
      body: quote,
      caret: quote.length,
    })
  })

  it('keeps an existing draft when inserting at caret 0, after a newline, or mid-line', () => {
    // Start of draft
    expect(insertQuoteAtCaret('既存の下書き', quote, 0)).toEqual({
      body: `${quote}既存の下書き`,
      caret: quote.length,
    })

    // Right after newline
    const afterNewline = insertQuoteAtCaret('前置き\n続き', quote, 4)
    expect(afterNewline).toEqual({
      body: `前置き\n${quote}続き`,
      caret: 4 + quote.length,
    })

    // Mid-line: inserts a leading newline so `> ` begins on its own line without losing any draft text
    const midLine = insertQuoteAtCaret('前置き 続き', quote, 4)
    expect(midLine).toEqual({
      body: `前置き \n${quote}続き`,
      caret: 4 + 1 + quote.length,
    })

    // Null/undefined caret appends to the end
    const appended = insertQuoteAtCaret('末尾', quote, null)
    expect(appended).toEqual({
      body: `末尾\n${quote}`,
      caret: 2 + 1 + quote.length,
    })
  })

  it('applies quote to Composer, focuses it, sets caret, and fences late async focus on Org/view switch', async () => {
    let draft = 'メモ\n'
    let current = true
    const focus = vi.fn()
    const setSelectionRange = vi.fn()
    const composer = { disabled: false, selectionStart: 3, focus, setSelectionRange }
    let resolveTick!: () => void
    const afterUpdate = () => new Promise<void>((resolve) => { resolveTick = resolve })

    const ok = applyQuoteToComposer({
      quoteText: quote,
      getDraft: () => draft,
      setDraft: (d) => { draft = d },
      getComposer: () => composer,
      isCurrent: () => current,
      afterUpdate,
    })
    expect(ok).toBe(true)
    expect(draft).toBe(`メモ\n${quote}`)

    // Simulate Organization switch before tick resolves: focus/selection must be fenced.
    current = false
    resolveTick()
    await Promise.resolve()
    expect(focus).not.toHaveBeenCalled()
    expect(setSelectionRange).not.toHaveBeenCalled()
  })

  it('does not insert when Composer is disabled or context is stale', () => {
    const setDraft = vi.fn()
    const disabledOk = applyQuoteToComposer({
      quoteText: quote,
      getDraft: () => '既存',
      setDraft,
      getComposer: () => ({ disabled: true, selectionStart: 0, focus: vi.fn() }),
      afterUpdate: async () => {},
    })
    expect(disabledOk).toBe(false)
    expect(setDraft).not.toHaveBeenCalled()

    const staleOk = applyQuoteToComposer({
      quoteText: quote,
      getDraft: () => '既存',
      setDraft,
      getComposer: () => ({ disabled: false, selectionStart: 0, focus: vi.fn() }),
      isCurrent: () => false,
      afterUpdate: async () => {},
    })
    expect(staleOk).toBe(false)
    expect(setDraft).not.toHaveBeenCalled()
  })

  it('matches palette quote view only when Organization, Channel, and active surface scope match', () => {
    const replyB: PaletteQuoteView = {
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      topicId: null,
      replyAnchorId: 'reply-b',
      surface: 'reply',
      searchOpen: false,
    }
    expect(matchesPaletteQuoteView(replyB, { ...replyB })).toBe(true)
    expect(matchesPaletteQuoteView(replyB, { ...replyB, replyAnchorId: 'reply-a' })).toBe(false)
    expect(matchesPaletteQuoteView(replyB, { ...replyB, replyAnchorId: null })).toBe(false)
    expect(matchesPaletteQuoteView(replyB, { ...replyB, organizationId: 'other-org' })).toBe(false)
    expect(matchesPaletteQuoteView(replyB, { ...replyB, channelId: 'other-ch' })).toBe(false)

    const topic1: PaletteQuoteView = {
      organizationId: ORG_ID,
      channelId: CHANNEL_ID,
      topicId: 'topic-1',
      replyAnchorId: null,
      surface: 'main',
      searchOpen: false,
    }
    expect(matchesPaletteQuoteView(topic1, { ...topic1 })).toBe(true)
    expect(matchesPaletteQuoteView(topic1, { ...topic1, topicId: null })).toBe(false)
    expect(matchesPaletteQuoteView(topic1, { ...topic1, topicId: 'topic-2' })).toBe(false)
    expect(matchesPaletteQuoteView(topic1, { ...topic1, searchOpen: true })).toBe(false)
  })
})

describe('message-quote: keymap conflict check and command palette (#1553)', () => {
  it('registers Q on message-row without conflicting with any other message-row chord', () => {
    const rowShortcuts = getShortcutsForScope('message-row', { messageWritesEnabled: true })
    const quoteDef = rowShortcuts.find((s) => s.id === 'message-quote')
    expect(quoteDef).toBeDefined()
    expect(formatShortcut('message-quote', 'mac')).toBe('Q')
    expect(formatShortcut('message-quote', 'other')).toBe('Q')

    // Every chord in message-row scope is unique (no conflict with Q or any other row key).
    const seen = new Set<string>()
    for (const def of rowShortcuts) {
      for (const chord of def.chords) {
        const key = `${chord.key.toLowerCase()}|${Boolean(chord.mod)}|${Boolean(chord.alt)}|${Boolean(chord.shift)}`
        expect(seen.has(key), `duplicate chord ${key} on ${def.id}`).toBe(false)
        seen.add(key)
      }
    }

    expect(shouldQuoteFromRowKey({ key: 'q' })).toBe(true)
    expect(shouldQuoteFromRowKey({ key: 'Q' })).toBe(true)
    expect(shouldQuoteFromRowKey({ key: 'q', ctrlKey: true })).toBe(false)
    expect(shouldQuoteFromRowKey({ key: 'q', metaKey: true })).toBe(false)
    expect(shouldQuoteFromRowKey({ key: 'q', altKey: true })).toBe(false)
    expect(shouldQuoteFromRowKey({ key: 'q', isComposing: true })).toBe(false)
    expect(shouldQuoteFromRowKey({ key: 'q', defaultPrevented: true })).toBe(false)
  })

  it('includes メッセージを引用 in the command palette only when available and dispatches it', () => {
    const withoutQuote = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        copyMessageLink: false,
        quoteMessage: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
      },
      platform: 'mac',
    })
    expect(withoutQuote.some((i) => i.id === 'action:quote-message')).toBe(false)

    const withQuote = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        copyMessageLink: true,
        quoteMessage: true,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
      },
      platform: 'mac',
    })
    const entry = withQuote.find((i) => i.id === 'action:quote-message')
    expect(entry).toMatchObject({ group: 'action', label: 'メッセージを引用', shortcut: 'Q' })

    const snapshot = buildCommandSnapshot({
      organizationUnavailable: false,
      routeChannelId: 'c1',
      selectedId: 'c1',
      routeTopicId: null,
      channels: [{ id: 'c1', name: 'general' }],
      collapsedSections: {},
      canTogglePanel: false,
      canCopyMessageLink: true,
      canQuoteMessage: true,
      panelOpen: false,
      platform: 'mac',
    })
    const quoteMessage = vi.fn()
    const actions: WorkspaceCommandActions = {
      openPalette: vi.fn(),
      closePalette: vi.fn(),
      openShortcuts: vi.fn(),
      copyMessageLink: vi.fn(),
      quoteMessage,
      togglePanel: vi.fn(),
      closePanel: vi.fn(),
      closeDrawer: vi.fn(),
      closeSearch: vi.fn(),
      focusComposer: vi.fn(),
      selectChannel: vi.fn(),
      selectTopic: vi.fn(),
    }
    expect(dispatchWorkspacePaletteCommand({ kind: 'quote-message' }, snapshot, actions)).toBe(true)
    expect(quoteMessage).toHaveBeenCalledTimes(1)
  })
})
