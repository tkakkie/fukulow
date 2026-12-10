import { reactionEmoji, type ReactionEmojiItem } from './reaction-emoji'

export type EmojiShortcodeRange = Readonly<{
  start: number
  end: number
  query: string
}>

const MAX_CANDIDATES = 10

function isUnsafeUtf16Boundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false
  const prev = text.charCodeAt(index - 1)
  const next = text.charCodeAt(index)
  // Reject splitting a UTF-16 surrogate pair
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) return true
  // Reject stopping before a variation selector (U+FE00..U+FE0F or U+E0100..U+E01EF)
  if (next >= 0xfe00 && next <= 0xfe0f) return true
  if (
    next === 0xdb40 &&
    index + 1 < text.length &&
    text.charCodeAt(index + 1) >= 0xdd00 &&
    text.charCodeAt(index + 1) <= 0xddef
  ) {
    return true
  }
  return false
}

/**
 * Matches a `:query` shortcode trigger at the start of the body or after whitespace,
 * requiring at least one non-whitespace, non-colon character before the caret.
 */
export function emojiShortcodeQuery(body: string, caret: number): EmojiShortcodeRange | null {
  const end = Math.max(0, Math.min(caret, body.length))
  if (isUnsafeUtf16Boundary(body, end)) return null
  const prefix = body.slice(0, end)
  const match = /(?:^|\s):([^\s:]+)$/.exec(prefix)
  if (!match) return null
  const start = prefix.lastIndexOf(':')
  if (isUnsafeUtf16Boundary(body, start)) return null
  return { start, end, query: match[1] }
}

/**
 * Filters the shared emoji catalog by Japanese lower-case substring match on label or emoji,
 * returning at most 10 items. Empty queries return nothing.
 */
export function emojiShortcodeCandidates(
  query: string,
  catalog: readonly ReactionEmojiItem[] = reactionEmoji,
): ReactionEmojiItem[] {
  if (query.length === 0) return []
  const needle = query.toLocaleLowerCase('ja')
  return catalog
    .filter(
      (item) =>
        item.label.toLocaleLowerCase('ja').includes(needle) ||
        item.emoji.toLocaleLowerCase('ja').includes(needle),
    )
    .slice(0, MAX_CANDIDATES)
}

/**
 * Replaces the matched `:query` range with the selected emoji and returns the updated body
 * and UTF-16 caret offset immediately after the inserted emoji.
 */
export function insertEmojiShortcode(
  body: string,
  range: Pick<EmojiShortcodeRange, 'start' | 'end'>,
  item: Pick<ReactionEmojiItem, 'emoji'>,
): { body: string; caret: number } {
  return {
    body: body.slice(0, range.start) + item.emoji + body.slice(range.end),
    caret: range.start + item.emoji.length,
  }
}
