import { describe, expect, it } from 'vitest'
import { applyComposerFormat } from './composer-format'

const MENTION_ID = '123e4567-e89b-12d3-a456-426614174000'
const MENTION_TOKEN = `@{member:${MENTION_ID}}`

describe('applyComposerFormat', () => {
  it('wraps a single-line selection and inserts a marker pair at a collapsed caret', () => {
    expect(
      applyComposerFormat({ value: 'hello world', selectionStart: 6, selectionEnd: 11, kind: 'bold' }),
    ).toEqual({ ok: true, value: 'hello **world**', selectionStart: 8, selectionEnd: 13 })

    expect(
      applyComposerFormat({ value: 'run cmd now', selectionStart: 4, selectionEnd: 7, kind: 'code' }),
    ).toEqual({ ok: true, value: 'run `cmd` now', selectionStart: 5, selectionEnd: 8 })

    expect(
      applyComposerFormat({ value: '', selectionStart: 0, selectionEnd: 0, kind: 'bold' }),
    ).toEqual({ ok: true, value: '****', selectionStart: 2, selectionEnd: 2 })

    expect(
      applyComposerFormat({ value: 'ab', selectionStart: 1, selectionEnd: 1, kind: 'code' }),
    ).toEqual({ ok: true, value: 'a``b', selectionStart: 2, selectionEnd: 2 })
  })

  it('handles Japanese text and surrogate-pair emoji without splitting code points', () => {
    const ja = 'こんにちは世界です'
    expect(
      applyComposerFormat({ value: ja, selectionStart: 5, selectionEnd: 7, kind: 'bold' }),
    ).toEqual({ ok: true, value: 'こんにちは**世界**です', selectionStart: 7, selectionEnd: 9 })

    expect(
      applyComposerFormat({ value: ja, selectionStart: 5, selectionEnd: 5, kind: 'code' }),
    ).toEqual({ ok: true, value: 'こんにちは``世界です', selectionStart: 6, selectionEnd: 6 })

    // '😀' is a UTF-16 surrogate pair (length 2)
    const emoji = '前😀後'
    expect(
      applyComposerFormat({ value: emoji, selectionStart: 1, selectionEnd: 3, kind: 'bold' }),
    ).toEqual({ ok: true, value: '前**😀**後', selectionStart: 3, selectionEnd: 5 })

    expect(
      applyComposerFormat({ value: emoji, selectionStart: 3, selectionEnd: 3, kind: 'code' }),
    ).toEqual({ ok: true, value: '前😀``後', selectionStart: 4, selectionEnd: 4 })

    // Splitting inside the surrogate pair at index 2 is refused for caret, start, and end
    expect(
      applyComposerFormat({ value: emoji, selectionStart: 2, selectionEnd: 2, kind: 'bold' }),
    ).toEqual({ ok: false, reason: 'invalid_selection' })
    expect(
      applyComposerFormat({ value: emoji, selectionStart: 2, selectionEnd: 4, kind: 'bold' }),
    ).toEqual({ ok: false, reason: 'invalid_selection' })
    expect(
      applyComposerFormat({ value: emoji, selectionStart: 0, selectionEnd: 2, kind: 'code' }),
    ).toEqual({ ok: false, reason: 'invalid_selection' })
  })

  it('refuses malformed selections and multiline selections while allowing single-line edits in multiline bodies', () => {
    for (const [selectionStart, selectionEnd] of [
      [null, 0],
      [0, undefined],
      [NaN, 1],
      [0, Infinity],
      [0.5, 2],
      [-1, 2],
      [0, 100],
      [4, 2],
    ] as const) {
      expect(
        applyComposerFormat({ value: 'hello', selectionStart, selectionEnd, kind: 'bold' }),
      ).toEqual({ ok: false, reason: 'invalid_selection' })
    }

    expect(
      applyComposerFormat({ value: 'line1\nline2', selectionStart: 2, selectionEnd: 8, kind: 'bold' }),
    ).toEqual({ ok: false, reason: 'multiline_selection' })
    expect(
      applyComposerFormat({ value: 'line1\r\nline2', selectionStart: 4, selectionEnd: 9, kind: 'code' }),
    ).toEqual({ ok: false, reason: 'multiline_selection' })
    expect(
      applyComposerFormat({ value: 'line1\rline2', selectionStart: 4, selectionEnd: 7, kind: 'bold' }),
    ).toEqual({ ok: false, reason: 'multiline_selection' })

    // Single-line selection or caret inside a multiline body is allowed
    expect(
      applyComposerFormat({ value: 'line1\nline2', selectionStart: 6, selectionEnd: 11, kind: 'bold' }),
    ).toEqual({ ok: true, value: 'line1\n**line2**', selectionStart: 8, selectionEnd: 13 })
    expect(
      applyComposerFormat({ value: 'line1\nline2', selectionStart: 6, selectionEnd: 6, kind: 'code' }),
    ).toEqual({ ok: true, value: 'line1\n``line2', selectionStart: 7, selectionEnd: 7 })
  })

  it('allows wrapping whole Mention tokens and refuses ranges that split a complete Mention token', () => {
    const text = `hi ${MENTION_TOKEN} ok`
    const tokenStart = 3
    const tokenEnd = tokenStart + MENTION_TOKEN.length

    // Whole token wrapped
    expect(
      applyComposerFormat({ value: text, selectionStart: tokenStart, selectionEnd: tokenEnd, kind: 'bold' }),
    ).toEqual({
      ok: true,
      value: `hi **${MENTION_TOKEN}** ok`,
      selectionStart: tokenStart + 2,
      selectionEnd: tokenEnd + 2,
    })

    // Surrounding text + whole token wrapped
    expect(
      applyComposerFormat({ value: text, selectionStart: 0, selectionEnd: text.length, kind: 'code' }),
    ).toEqual({
      ok: true,
      value: `\`${text}\``,
      selectionStart: 1,
      selectionEnd: text.length + 1,
    })

    // Caret immediately before or after the token is allowed
    expect(
      applyComposerFormat({ value: text, selectionStart: tokenStart, selectionEnd: tokenStart, kind: 'bold' }),
    ).toEqual({
      ok: true,
      value: `hi ****${MENTION_TOKEN} ok`,
      selectionStart: tokenStart + 2,
      selectionEnd: tokenStart + 2,
    })
    expect(
      applyComposerFormat({ value: text, selectionStart: tokenEnd, selectionEnd: tokenEnd, kind: 'code' }),
    ).toEqual({
      ok: true,
      value: `hi ${MENTION_TOKEN}\`\` ok`,
      selectionStart: tokenEnd + 1,
      selectionEnd: tokenEnd + 1,
    })

    // Splitting the token at caret, left overlap, right overlap, or inner subrange is refused
    for (const [selectionStart, selectionEnd] of [
      [tokenStart + 1, tokenStart + 1],
      [tokenStart + 10, tokenStart + 10],
      [0, tokenStart + 5],
      [tokenStart, tokenEnd - 1],
      [tokenStart + 1, tokenEnd],
      [tokenStart + 5, text.length],
      [tokenStart + 2, tokenEnd - 2],
    ]) {
      expect(
        applyComposerFormat({ value: text, selectionStart, selectionEnd, kind: 'bold' }),
      ).toEqual({ ok: false, reason: 'splits_mention' })
    }

    // Incomplete or non-M1 mention text is treated as ordinary text
    const malformed = '@{member:not-a-uuid}'
    expect(
      applyComposerFormat({ value: malformed, selectionStart: 2, selectionEnd: 8, kind: 'bold' }),
    ).toEqual({ ok: true, value: '@{**member**:not-a-uuid}', selectionStart: 4, selectionEnd: 10 })
  })

  it('refuses a selection that already contains the same delimiter, and refuses disabled or composing state', () => {
    expect(
      applyComposerFormat({ value: 'a **b** c', selectionStart: 2, selectionEnd: 7, kind: 'bold' }),
    ).toEqual({ ok: false, reason: 'contains_delimiter' })
    expect(
      applyComposerFormat({ value: 'a ** b', selectionStart: 0, selectionEnd: 6, kind: 'bold' }),
    ).toEqual({ ok: false, reason: 'contains_delimiter' })
    expect(
      applyComposerFormat({ value: 'a `b` c', selectionStart: 2, selectionEnd: 5, kind: 'code' }),
    ).toEqual({ ok: false, reason: 'contains_delimiter' })

    // Single asterisk is not the bold delimiter; opposite delimiter is allowed
    expect(
      applyComposerFormat({ value: 'a * b', selectionStart: 0, selectionEnd: 5, kind: 'bold' }),
    ).toEqual({ ok: true, value: '**a * b**', selectionStart: 2, selectionEnd: 7 })
    expect(
      applyComposerFormat({ value: '`code`', selectionStart: 0, selectionEnd: 6, kind: 'bold' }),
    ).toEqual({ ok: true, value: '**`code`**', selectionStart: 2, selectionEnd: 8 })
    expect(
      applyComposerFormat({ value: '**bold**', selectionStart: 0, selectionEnd: 8, kind: 'code' }),
    ).toEqual({ ok: true, value: '`**bold**`', selectionStart: 1, selectionEnd: 9 })

    expect(
      applyComposerFormat({ value: 'hello', selectionStart: 0, selectionEnd: 5, kind: 'bold', disabled: true }),
    ).toEqual({ ok: false, reason: 'disabled' })
    expect(
      applyComposerFormat({ value: 'hello', selectionStart: 0, selectionEnd: 5, kind: 'code', composing: true }),
    ).toEqual({ ok: false, reason: 'composing' })
  })
})
