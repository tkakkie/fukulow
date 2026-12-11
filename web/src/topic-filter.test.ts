import { describe, expect, it } from 'vitest'
import { filterLoadedTopics, matchesTopicName, normalizeTopicFilterText } from './topic-filter'

type SampleTopic = {
  readonly topicId: string
  readonly name: string | null | undefined
  readonly unreadCount: number
  readonly mentionUnreadCount: number
}

describe('topic-filter', () => {
  it('matches full-width and half-width kana and ASCII via NFKC without mutating display names', () => {
    const topics: SampleTopic[] = [
      { topicId: 't-kana-full', name: 'デプロイ手順', unreadCount: 2, mentionUnreadCount: 0 },
      { topicId: 't-kana-half', name: 'ﾃｽﾄ結果', unreadCount: 0, mentionUnreadCount: 1 },
      { topicId: 't-ascii-full', name: 'ＡＰＩ設計１２３', unreadCount: 0, mentionUnreadCount: 0 },
      { topicId: 't-ascii-half', name: 'WebSocket 2026', unreadCount: 1, mentionUnreadCount: 0 },
      { topicId: 't-hira', name: 'でぷろい', unreadCount: 0, mentionUnreadCount: 0 },
    ]

    // Half-width kana query matches full-width kana name (including dakuten)
    const kanaFromHalf = filterLoadedTopics(topics, 'ﾃﾞﾌﾟﾛｲ', (t) => t.name)
    expect(kanaFromHalf.map((t) => t.topicId)).toEqual(['t-kana-full'])
    expect(kanaFromHalf[0]!.name).toBe('デプロイ手順')

    // Full-width kana query matches half-width kana name
    const kanaFromFull = filterLoadedTopics(topics, 'テスト', (t) => t.name)
    expect(kanaFromFull.map((t) => t.topicId)).toEqual(['t-kana-half'])
    expect(kanaFromFull[0]!.name).toBe('ﾃｽﾄ結果')

    // Half-width ASCII query matches full-width ASCII + digits
    const asciiFromHalf = filterLoadedTopics(topics, 'api設計123', (t) => t.name)
    expect(asciiFromHalf.map((t) => t.topicId)).toEqual(['t-ascii-full'])
    expect(asciiFromHalf[0]!.name).toBe('ＡＰＩ設計１２３')

    // Full-width ASCII query matches half-width ASCII
    const asciiFromFull = filterLoadedTopics(topics, 'ＷＥＢＳＯＣＫＥＴ　２０２６', (t) => t.name)
    expect(asciiFromFull.map((t) => t.topicId)).toEqual(['t-ascii-half'])
    expect(asciiFromFull[0]!.name).toBe('WebSocket 2026')

    // Only NFKC + lowercasing: hiragana does not fold to katakana
    expect(matchesTopicName('デプロイ手順', 'でぷろい')).toBe(false)
    expect(normalizeTopicFilterText('ﾃﾞﾌﾟﾛｲＡＢＣ')).toBe('デプロイabc')
  })

  it('matches case-insensitively while leaving displayed names untouched', () => {
    const topics: SampleTopic[] = [
      { topicId: 't-1', name: 'Release Notes', unreadCount: 0, mentionUnreadCount: 0 },
      { topicId: 't-2', name: 'incident-response', unreadCount: 3, mentionUnreadCount: 1 },
      { topicId: 't-3', name: 'RELEASE_CHECKLIST', unreadCount: 1, mentionUnreadCount: 0 },
    ]

    const matched = filterLoadedTopics(topics, 'rElEaSe', (t) => t.name)
    expect(matched.map((t) => t.topicId)).toEqual(['t-1', 't-3'])
    expect(matched.map((t) => t.name)).toEqual(['Release Notes', 'RELEASE_CHECKLIST'])
  })

  it('preserves activity order and unread/mention badge metadata', () => {
    const topics: SampleTopic[] = [
      { topicId: 't-newest', name: '障害対応 Alpha', unreadCount: 5, mentionUnreadCount: 2 },
      { topicId: 't-mid', name: '定例ミーティング', unreadCount: 1, mentionUnreadCount: 0 },
      { topicId: 't-older', name: '障害対応 Beta', unreadCount: 0, mentionUnreadCount: 0 },
      { topicId: 't-oldest', name: '過去障害対応', unreadCount: 12, mentionUnreadCount: 4 },
    ]

    const matched = filterLoadedTopics(topics, '障害対応', (t) => t.name)
    expect(matched).toEqual([
      { topicId: 't-newest', name: '障害対応 Alpha', unreadCount: 5, mentionUnreadCount: 2 },
      { topicId: 't-older', name: '障害対応 Beta', unreadCount: 0, mentionUnreadCount: 0 },
      { topicId: 't-oldest', name: '過去障害対応', unreadCount: 12, mentionUnreadCount: 4 },
    ])
  })

  it('keeps unnamed rows when unfiltered and excludes them when a non-empty filter is active', () => {
    const topics: SampleTopic[] = [
      { topicId: 't-named', name: 'トピック整理', unreadCount: 1, mentionUnreadCount: 0 },
      { topicId: 't-null', name: null, unreadCount: 2, mentionUnreadCount: 0 },
      { topicId: 't-undef', name: undefined, unreadCount: 0, mentionUnreadCount: 1 },
      { topicId: 't-empty', name: '', unreadCount: 0, mentionUnreadCount: 0 },
    ]

    // Empty query keeps all rows including unnamed rows in original order
    expect(filterLoadedTopics(topics, '', (t) => t.name).map((t) => t.topicId)).toEqual([
      't-named',
      't-null',
      't-undef',
      't-empty',
    ])

    // Non-empty query (even matching the fallback label 'トピック') only matches named rows
    expect(filterLoadedTopics(topics, 'トピック', (t) => t.name).map((t) => t.topicId)).toEqual([
      't-named',
    ])
    expect(matchesTopicName(null, 'トピック')).toBe(false)
    expect(matchesTopicName(undefined, 'トピック')).toBe(false)
    expect(matchesTopicName('', 'トピック')).toBe(false)
    expect(matchesTopicName(null, '')).toBe(true)
  })
})
