import type { Message } from './api'
import type { MentionName } from './mentions'
import { buildMessageLinkUrl } from './message-link'

// Matches the exact token grammar accepted by server/src/messages/mentions.rs (`extract`).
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

function formatDisplayName(name: string): string {
  const trimmed = name.trim()
  return trimmed.length > 0 ? trimmed : UNKNOWN_MENTION_NAME
}

/**
 * Removes any substring accepted by `server/src/messages/mentions.rs` from assembled text.
 * Repeats until stable so nested or concatenated fragments can never survive as a live token.
 */
function stripLiveMentionTokens(text: string): string {
  let current = text
  for (;;) {
    const next = current.replace(MENTION_TOKEN_PATTERN, `@${UNKNOWN_MENTION_NAME}`)
    if (next === current) return current
    current = next
  }
}

/**
 * Replaces every `@{member:…}` token with plain text (`@表示名` or `@メンバー`) so sending
 * a quoted Message creates no Mention or Mention Unread. Never consults display identities
 * for tokens that were not accepted in the original Message's `mentions` set, and sanitizes
 * the final assembled text after all concatenation.
 */
export function neutralizeMentionTokens(
  body: string | null | undefined,
  mentions?: Message['mentions'],
  resolveMentionName?: MentionName,
): string {
  const accepted = new Map((mentions ?? []).map((target) => [target.member_id, target.name]))
  const expanded = (body ?? '').replace(MENTION_TOKEN_PATTERN, (_token, id: string) => {
    const fallback = accepted.get(id)
    if (fallback === undefined) return `@${UNKNOWN_MENTION_NAME}`
    const resolved = resolveMentionName?.(id, fallback, mentions) ?? fallback
    return `@${formatDisplayName(resolved)}`
  })
  return stripLiveMentionTokens(expanded)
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
  return stripLiveMentionTokens(`${quotedLines}\n${link}\n\n`)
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
