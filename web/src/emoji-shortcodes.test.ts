import { describe, expect, it } from 'vitest'
import {
  emojiShortcodeCandidates,
  emojiShortcodeQuery,
  insertEmojiShortcode,
} from './emoji-shortcodes'
import { reactionEmoji, type ReactionEmojiItem } from './reaction-emoji'

describe('emojiShortcodeQuery', () => {
  it('triggers at start of body and after whitespace', () => {
    expect(emojiShortcodeQuery(':いい', 3)).toEqual({ start: 0, end: 3, query: 'いい' })
    expect(emojiShortcodeQuery('こんにちは :いい', 9)).toEqual({ start: 6, end: 9, query: 'いい' })
    expect(emojiShortcodeQuery('1行目\n:お祝い', 8)).toEqual({ start: 4, end: 8, query: 'お祝い' })
    expect(emojiShortcodeQuery('前\t:ok', 5)).toEqual({ start: 2, end: 5, query: 'ok' })
    expect(emojiShortcodeQuery('前\u3000:完了', 5)).toEqual({ start: 2, end: 5, query: '完了' })
  })

  it('matches in the middle of a draft when caret is right after the query', () => {
    const body = '前 :いい 後'
    expect(emojiShortcodeQuery(body, 5)).toEqual({ start: 2, end: 5, query: 'いい' })
  })

  it('does not trigger inside URLs, times, words, empty queries, or trailing colons', () => {
    for (const text of [
      '',
      ':',
      ' :',
      'https://x',
      '参考 https://example.com',
      '12:30',
      '集合 12:30',
      'a:b',
      ':いい:',
      ':いい 続き',
      '::',
    ]) {
      expect(emojiShortcodeQuery(text, text.length), `expected null for ${JSON.stringify(text)}`).toBeNull()
    }
  })

  it('rejects a caret inside a surrogate pair or before a variation selector, and accepts full emoji boundaries', () => {
    // `:👍` has length 3 (':' + high surrogate + low surrogate): offset 2 splits 👍
    expect(emojiShortcodeQuery(':👍', 2)).toBeNull()
    expect(emojiShortcodeQuery(':👍', 3)).toEqual({ start: 0, end: 3, query: '👍' })

    // `:❤️` has length 3 (':' + U+2764 + U+FE0F): offset 2 stops before the variation selector
    expect(emojiShortcodeQuery(':❤️', 2)).toBeNull()
    expect(emojiShortcodeQuery(':❤️', 3)).toEqual({ start: 0, end: 3, query: '❤️' })
    expect(emojiShortcodeQuery('前 :❤️ 後', 4)).toBeNull()
    expect(emojiShortcodeQuery('前 :❤️ 後', 5)).toEqual({ start: 2, end: 5, query: '❤️' })
  })
})

describe('emojiShortcodeCandidates', () => {
  it('matches Japanese labels and ASCII case-insensitively with ja locale, and matches emoji directly', () => {
    expect(emojiShortcodeCandidates('いい')).toEqual([{ emoji: '👍', label: 'いいね' }])
    expect(emojiShortcodeCandidates('ok')).toEqual([{ emoji: '🆗', label: 'OK' }])
    expect(emojiShortcodeCandidates('OK')).toEqual([{ emoji: '🆗', label: 'OK' }])
    expect(emojiShortcodeCandidates('👍')).toEqual([{ emoji: '👍', label: 'いいね' }])
  })

  it('returns nothing for empty query or unmatched query', () => {
    expect(emojiShortcodeCandidates('')).toEqual([])
    expect(emojiShortcodeCandidates('存在しない候補')).toEqual([])
  })

  it('caps results at 10 items', () => {
    const many: ReactionEmojiItem[] = Array.from({ length: 15 }, (_, index) => ({
      emoji: reactionEmoji[index % reactionEmoji.length].emoji,
      label: `テスト${index}`,
    }))
    expect(emojiShortcodeCandidates('テスト', many)).toHaveLength(10)
  })
})

describe('insertEmojiShortcode', () => {
  it('replaces only the matched range, keeps surrounding draft text, and handles surrogate-pair emoji length', () => {
    const body = 'お疲れさま :いい また明日'
    const caretBefore = 'お疲れさま :いい'.length
    const range = emojiShortcodeQuery(body, caretBefore)!
    const thumbsUp = reactionEmoji.find((item) => item.emoji === '👍')!
    expect(thumbsUp.emoji.length).toBe(2)

    const result = insertEmojiShortcode(body, range, thumbsUp)
    expect(result).toEqual({
      body: 'お疲れさま 👍 また明日',
      caret: range.start + 2,
    })
    expect(result.body.slice(0, result.caret)).toBe('お疲れさま 👍')
    expect(result.body.slice(result.caret)).toBe(' また明日')
  })

  it('handles start-of-body insertion and multi-code-unit variation selector emoji', () => {
    const range = emojiShortcodeQuery(':ハート', 4)!
    const heart = reactionEmoji.find((item) => item.emoji === '❤️')!
    const result = insertEmojiShortcode(':ハート', range, heart)
    expect(result).toEqual({
      body: '❤️',
      caret: heart.emoji.length,
    })
  })
})
