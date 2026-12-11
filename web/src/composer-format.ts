export type ComposerFormatKind = 'bold' | 'code'

export type ComposerFormatRefusalReason =
  | 'disabled'
  | 'composing'
  | 'invalid_selection'
  | 'multiline_selection'
  | 'contains_delimiter'
  | 'splits_mention'

export type ComposerFormatResult =
  | { ok: true; value: string; selectionStart: number; selectionEnd: number }
  | { ok: false; reason: ComposerFormatRefusalReason }

export interface ComposerFormatInput {
  value: string
  selectionStart: number | null | undefined
  selectionEnd: number | null | undefined
  kind: ComposerFormatKind
  disabled?: boolean
  composing?: boolean
}

const MARKERS: Record<ComposerFormatKind, string> = {
  bold: '**',
  code: '`',
}

const MENTION_TOKEN_PATTERN =
  /@\{member:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}/g

function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false
  const prev = text.charCodeAt(index - 1)
  const next = text.charCodeAt(index)
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
}

function splitsCompleteMentionToken(text: string, start: number, end: number): boolean {
  MENTION_TOKEN_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MENTION_TOKEN_PATTERN.exec(text)) !== null) {
    const tokenStart = match.index
    const tokenEnd = tokenStart + match[0].length
    if ((tokenStart < start && start < tokenEnd) || (tokenStart < end && end < tokenEnd)) {
      return true
    }
  }
  return false
}

/**
 * Wraps a single-line selection or inserts a marker pair at a valid caret
 * for bold (`**`) or inline code (`` ` ``). Pure function with no DOM or Svelte state.
 */
export function applyComposerFormat(input: ComposerFormatInput): ComposerFormatResult {
  if (input.disabled) return { ok: false, reason: 'disabled' }
  if (input.composing) return { ok: false, reason: 'composing' }

  const { value, selectionStart, selectionEnd, kind } = input
  if (
    typeof selectionStart !== 'number' ||
    typeof selectionEnd !== 'number' ||
    !Number.isInteger(selectionStart) ||
    !Number.isInteger(selectionEnd) ||
    selectionStart < 0 ||
    selectionEnd < selectionStart ||
    selectionEnd > value.length
  ) {
    return { ok: false, reason: 'invalid_selection' }
  }

  if (splitsSurrogatePair(value, selectionStart) || splitsSurrogatePair(value, selectionEnd)) {
    return { ok: false, reason: 'invalid_selection' }
  }

  const selected = value.slice(selectionStart, selectionEnd)
  if (selected.includes('\n') || selected.includes('\r')) {
    return { ok: false, reason: 'multiline_selection' }
  }

  const marker = MARKERS[kind]
  if (selected.includes(marker)) {
    return { ok: false, reason: 'contains_delimiter' }
  }

  if (splitsCompleteMentionToken(value, selectionStart, selectionEnd)) {
    return { ok: false, reason: 'splits_mention' }
  }

  const nextValue =
    value.slice(0, selectionStart) + marker + selected + marker + value.slice(selectionEnd)
  return {
    ok: true,
    value: nextValue,
    selectionStart: selectionStart + marker.length,
    selectionEnd: selectionEnd + marker.length,
  }
}
