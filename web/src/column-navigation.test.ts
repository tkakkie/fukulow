import { describe, expect, it } from 'vitest'
import {
  buildColumnNavItems,
  orderVisibleSectionGroups,
  sectionGroupKey,
  stepColumnNav,
} from './column-navigation'

describe('column-navigation: Alt+↑/↓ and Alt+Shift+↑/↓ column order (docs/ui.md §9)', () => {
  it('orders custom sections, other channels, up to 5 newest topics under the selected channel, and DMs', () => {
    const items = buildColumnNavItems({
      channels: [
        { id: 'c1' },
        { id: 'c2' },
        { id: 'c3' },
      ],
      sectionGroups: [
        { id: 'sec-1', channels: [{ id: 'c2' }] },
        { id: null, channels: [{ id: 'c1' }, { id: 'c3' }] },
      ],
      selectedChannelId: 'c1',
      selectedChannelTopics: [
        { topicId: 't1' },
        { topicId: 't2' },
        { topicId: 't3' },
        { topicId: 't4' },
        { topicId: 't5' },
        { topicId: 't6' },
      ],
      dmChannelIds: ['dm-1'],
      channelUnreadCount: (id) => (id === 'c3' || id === 'dm-1' ? 2 : 0),
      topicUnreadCounts: { t5: { unreadCount: 1 } },
    })

    expect(items).toEqual([
      { kind: 'channel', channelId: 'c2', unread: false },
      { kind: 'channel', channelId: 'c1', unread: false },
      { kind: 'topic', channelId: 'c1', topicId: 't6', unread: false },
      { kind: 'topic', channelId: 'c1', topicId: 't5', unread: true },
      { kind: 'topic', channelId: 'c1', topicId: 't4', unread: false },
      { kind: 'topic', channelId: 'c1', topicId: 't3', unread: false },
      { kind: 'topic', channelId: 'c1', topicId: 't2', unread: false },
      { kind: 'channel', channelId: 'c3', unread: true },
      { kind: 'channel', channelId: 'dm-1', unread: true },
    ])
  })

  it('steps forward and backward with wrap-around for Alt+↓ and Alt+↑', () => {
    const items = buildColumnNavItems({
      channels: [{ id: 'c1' }, { id: 'c2' }],
      selectedChannelId: 'c1',
      selectedChannelTopics: [{ topicId: 't1' }],
    })

    expect(stepColumnNav(items, { channelId: 'c1', topicId: null }, 'next', false)).toEqual({
      kind: 'topic',
      channelId: 'c1',
      topicId: 't1',
      unread: false,
    })
    expect(stepColumnNav(items, { channelId: 'c1', topicId: 't1' }, 'next', false)).toEqual({
      kind: 'channel',
      channelId: 'c2',
      unread: false,
    })
    expect(stepColumnNav(items, { channelId: 'c2', topicId: null }, 'next', false)).toEqual({
      kind: 'channel',
      channelId: 'c1',
      unread: false,
    })
    expect(stepColumnNav(items, { channelId: 'c1', topicId: null }, 'prev', false)).toEqual({
      kind: 'channel',
      channelId: 'c2',
      unread: false,
    })
  })

  it('steps only between Unread targets for Alt+Shift+↑/↓ and returns null when none exists', () => {
    const items = buildColumnNavItems({
      channels: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }],
      selectedChannelId: 'c1',
      selectedChannelTopics: [{ topicId: 't1' }, { topicId: 't2' }],
      channelUnreadCount: (id) => (id === 'c3' ? 3 : 0),
      topicUnreadCounts: { t1: { unreadCount: 1 } },
    })

    expect(stepColumnNav(items, { channelId: 'c1', topicId: null }, 'next', true)).toEqual({
      kind: 'topic',
      channelId: 'c1',
      topicId: 't1',
      unread: true,
    })
    expect(stepColumnNav(items, { channelId: 'c1', topicId: 't1' }, 'next', true)).toEqual({
      kind: 'channel',
      channelId: 'c3',
      unread: true,
    })
    expect(stepColumnNav(items, { channelId: 'c3', topicId: null }, 'prev', true)).toEqual({
      kind: 'topic',
      channelId: 'c1',
      topicId: 't1',
      unread: true,
    })

    const allRead = buildColumnNavItems({
      channels: [{ id: 'c1' }, { id: 'c2' }],
      selectedChannelId: 'c1',
    })
    expect(stepColumnNav(allRead, { channelId: 'c1', topicId: null }, 'next', true)).toBeNull()
  })

  it('skips collapsed sections in rendered column order so Alt+↓ jumps directly to the next visible Channel', () => {
    const groups = [
      { id: 'sec-1', channels: [{ id: 'c1' }] },
      { id: 'sec-collapsed', channels: [{ id: 'c-hidden-1' }, { id: 'c-hidden-2' }] },
      { id: null, channels: [{ id: 'c2' }] },
    ]
    expect(orderVisibleSectionGroups(groups).map((g) => g.id)).toEqual(['sec-1', 'sec-collapsed', null])

    const items = buildColumnNavItems({
      channels: [{ id: 'c1' }, { id: 'c-hidden-1' }, { id: 'c-hidden-2' }, { id: 'c2' }],
      sectionGroups: groups,
      collapsedSections: { [sectionGroupKey('sec-collapsed')]: true },
      selectedChannelId: 'c1',
    })

    expect(items.filter((item) => !item.collapsed).map((item) => item.channelId)).toEqual(['c1', 'c2'])
    expect(stepColumnNav(items, { channelId: 'c1', topicId: null }, 'next', false)).toEqual({
      kind: 'channel',
      channelId: 'c2',
      unread: false,
    })
    expect(stepColumnNav(items, { channelId: 'c2', topicId: null }, 'prev', false)).toEqual({
      kind: 'channel',
      channelId: 'c1',
      unread: false,
    })

    // Collapsing the ungrouped ("その他のチャンネル") section also skips its hidden rows
    const otherCollapsed = buildColumnNavItems({
      channels: [{ id: 'c1' }, { id: 'c2' }],
      sectionGroups: [
        { id: 'sec-1', channels: [{ id: 'c1' }] },
        { id: null, channels: [{ id: 'c2' }] },
      ],
      collapsedSections: { [sectionGroupKey(null)]: true },
      selectedChannelId: 'c1',
    })
    expect(otherCollapsed.filter((item) => !item.collapsed).map((item) => item.channelId)).toEqual(['c1'])
    expect(stepColumnNav(otherCollapsed, { channelId: 'c1', topicId: null }, 'next', false)).toBeNull()
  })

  it('keeps the selected row as the position anchor when its section is collapsed and skips collapsed rows only as destinations', () => {
    const items = buildColumnNavItems({
      channels: [{ id: 'A' }, { id: 'B' }, { id: 'C' }, { id: 'D' }],
      sectionGroups: [
        { id: 'sec-a', channels: [{ id: 'A' }] },
        { id: 'sec-b', channels: [{ id: 'B' }] },
        { id: 'sec-cd', channels: [{ id: 'C' }, { id: 'D' }] },
      ],
      collapsedSections: { [sectionGroupKey('sec-b')]: true },
      selectedChannelId: 'B',
    })

    expect(stepColumnNav(items, { channelId: 'B', topicId: null }, 'next', false)).toEqual({
      kind: 'channel',
      channelId: 'C',
      unread: false,
    })
    expect(stepColumnNav(items, { channelId: 'B', topicId: null }, 'prev', false)).toEqual({
      kind: 'channel',
      channelId: 'A',
      unread: false,
    })
  })
})
