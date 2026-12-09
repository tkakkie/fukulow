import type { Message } from './api'
import type { MentionName } from './mentions'
import { buildMessageLinkUrl } from './message-link'

const MENTION_TOKEN_PATTERN = /@\{member:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}/g
const UNKNOWN_MENTION_NAME = 'メンバー'

export type FormatQuotedMessageInput = {
  readonly body: string | null | undefined
  readonly mentions?: Message['mentions']
  readonly resolveMentionName?: MentionName
  readonly origin: string
  readonly organizationId: string
  readonly channelId: string
  readonly messageId: string
  readonly createdSeq: number
}

export type QuoteComposerTarget = {
  readonly disabled?: boolean
  readonly selectionStart?: number | null
  focus(): void
  setSelectionRange?(start: number, end: number): void
}

function sanitizeDisplayName(name: string): string {
  const cleaned = name.replace(MENTION_TOKEN_PATTERN, `@${UNKNOWN_MENTION_NAME}`).trim()
  return cleaned.length > 0 ? cleaned : UNKNOWN_MENTION_NAME
}

/**
 * Replaces every `@{member:…}` token with plain text (`@表示名` or `@メンバー`) so sending
 * a quoted Message creates no Mention or Mention Unread. Never consults display identities
 * for tokens that were not accepted in the original Message's `mentions` set.
 */
export function neutralizeMentionTokens(
  body: string | null | undefined,
  mentions?: Message['mentions'],
  resolveMentionName?: MentionName,
): string {
  const accepted = new Map((mentions ?? []).map((target) => [target.member_id, target.name]))
  return (body ?? '').replace(MENTION_TOKEN_PATTERN, (_token, id: string) => {
    const fallback = accepted.get(id)
    if (fallback === undefined) return `@${UNKNOWN_MENTION_NAME}`
    const resolved = resolveMentionName?.(id, fallback, mentions) ?? fallback
    return `@${sanitizeDisplayName(resolved)}`
  })
}

/**
 * Formats a confirmed Message as a quote block (`> ` per line, CRLF normalized,
 * Mention tokens neutralized) followed by its canonical Message link and an empty line.
 */
export function formatQuotedMessage(input: FormatQuotedMessageInput): string {
  const neutralized = neutralizeMentionTokens(input.body, input.mentions, input.resolveMentionName)
  const normalized = neutralized.replace(/\r\n?/g, '\n')
  const quotedLines = normalized
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
  const link = buildMessageLinkUrl(
    input.origin,
    input.organizationId,
    input.channelId,
    input.messageId,
    input.createdSeq,
  )
  return `${quotedLines}\n${link}\n\n`
}

/**
 * Inserts formatted quote text at `caret` without replacing any existing draft text.
 * Starts the quote on a new line when inserting after non-newline characters so `> `
 * always begins at column 0 and renders as a block quote.
 */
export function insertQuoteAtCaret(
  draft: string,
  quoteText: string,
  caret?: number | null,
): { readonly body: string; readonly caret: number } {
  const pos =
    caret === null || caret === undefined || !Number.isFinite(caret)
      ? draft.length
      : Math.max(0, Math.min(draft.length, Math.trunc(caret)))
  const prefix = pos > 0 && draft[pos - 1] !== '\n' ? '\n' : ''
  const inserted = `${prefix}${quoteText}`
  return {
    body: draft.slice(0, pos) + inserted + draft.slice(pos),
    caret: pos + inserted.length,
  }
}

/**
 * Inserts a formatted quote into the active Composer draft at the current caret,
 * then focuses the Composer and places the caret after the inserted quote.
 * Fences both the draft update and the post-update focus/caret restoration.
 */
export function applyQuoteToComposer(options: {
  readonly quoteText: string | null
  readonly getDraft: () => string
  readonly setDraft: (draft: string) => void
  readonly getComposer: () => QuoteComposerTarget | null | undefined
  readonly isCurrent?: () => boolean
  readonly afterUpdate: () => Promise<void>
}): boolean {
  if (!options.quoteText) return false
  if (options.isCurrent && !options.isCurrent()) return false
  const composer = options.getComposer()
  if (composer?.disabled) return false
  const next = insertQuoteAtCaret(options.getDraft(), options.quoteText, composer?.selectionStart)
  options.setDraft(next.body)
  void options.afterUpdate().then(() => {
    if (options.isCurrent && !options.isCurrent()) return
    const currentComposer = options.getComposer()
    if (!currentComposer || currentComposer.disabled) return
    currentComposer.focus()
    currentComposer.setSelectionRange?.(next.caret, next.caret)
  })
  return true
}
