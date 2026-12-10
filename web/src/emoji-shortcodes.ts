import { reactionEmoji, type ReactionEmojiItem } from './reaction-emoji'

export type EmojiShortcodeRange = Readonly<{
  start: number
  end: number
  query: string
}>

const MAX_CANDIDATES = 10

/**
 * Matches a `:query` shortcode trigger at the start of the body or after whitespace,
 * requiring at least one non-whitespace, non-colon character before the caret.
 */
export function emojiShortcodeQuery(body: string, caret: number): EmojiShortcodeRange | null {
  const end = Math.max(0, Math.min(caret, body.length))
  const prefix = body.slice(0, end)
  const match = /(?:^|\s):([^\s:]+)$/.exec(prefix)
  return match ? { start: prefix.lastIndexOf(':'), end, query: match[1] } : null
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
