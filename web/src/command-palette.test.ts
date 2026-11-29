import { describe, expect, it } from 'vitest'
import { buildPaletteItems, filterAndGroupPaletteItems, stepPaletteIndex } from './command-palette'

describe('command-palette: grouping, filtering and single-source shortcut hints (docs/ui.md §9)', () => {
  it('groups loaded channels, topics and actions with platform-specific shortcut hints', () => {
    const macItems = buildPaletteItems({
      channels: [
        { id: 'c1', name: 'general', unread: false },
        { id: 'c2', name: 'design', unread: true },
      ],
      topics: [{ topicId: 't1', name: 'リリース準備', channelName: 'general' }],
      canTogglePanel: true,
      panelOpen: false,
      platform: 'mac',
    })

    const { groups, flat } = filterAndGroupPaletteItems(macItems, '')
    expect(groups.map((g) => g.title)).toEqual(['チャンネル', 'トピック', '操作'])
    expect(groups[0].items.map((i) => i.label)).toEqual(['# general', '# design'])
    expect(groups[1].items.map((i) => i.label)).toEqual(['リリース準備'])
    expect(groups[2].items.find((i) => i.id === 'action:toggle-panel')?.shortcut).toBe('⌘.')
    expect(groups[2].items.find((i) => i.id === 'action:open-shortcuts')?.shortcut).toBe('⌘/')
    expect(flat.length).toBe(groups.reduce((n, g) => n + g.items.length, 0))

    const otherItems = buildPaletteItems({
      channels: [],
      topics: [],
      canTogglePanel: false,
      panelOpen: false,
      platform: 'other',
    })
    const otherGrouped = filterAndGroupPaletteItems(otherItems, '')
    expect(otherGrouped.groups.map((g) => g.title)).toEqual(['操作'])
    expect(otherGrouped.flat.find((i) => i.id === 'action:toggle-panel')).toBeUndefined()
    expect(otherGrouped.flat.find((i) => i.id === 'action:open-shortcuts')?.shortcut).toBe('Ctrl+/')
  })

  it('filters across labels, details and keywords without omitting matching groups', () => {
    const items = buildPaletteItems({
      channels: [
        { id: 'c1', name: 'general' },
        { id: 'c2', name: 'random' },
      ],
      topics: [{ topicId: 't1', name: '週次MTG', channelName: 'general' }],
      canTogglePanel: true,
      panelOpen: true,
      platform: 'mac',
    })

    expect(filterAndGroupPaletteItems(items, 'general').groups.map((g) => g.title)).toEqual([
      'チャンネル',
      'トピック',
    ])
    expect(filterAndGroupPaletteItems(items, 'パネル').flat.map((i) => i.label)).toEqual(['パネルを閉じる'])
    expect(filterAndGroupPaletteItems(items, '存在しない').flat).toEqual([])
  })

  it('wraps active index cleanly when stepping next/prev', () => {
    expect(stepPaletteIndex(0, 3, 'next')).toBe(1)
    expect(stepPaletteIndex(2, 3, 'next')).toBe(0)
    expect(stepPaletteIndex(0, 3, 'prev')).toBe(2)
    expect(stepPaletteIndex(-1, 3, 'next')).toBe(0)
    expect(stepPaletteIndex(-1, 3, 'prev')).toBe(2)
    expect(stepPaletteIndex(0, 0, 'next')).toBe(-1)
  })
})
