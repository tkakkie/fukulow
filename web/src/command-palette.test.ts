import { describe, expect, it } from 'vitest'
import {
  buildPaletteItems,
  filterAndGroupPaletteItems,
  resolveActivePaletteItem,
  stepPaletteActiveId,
} from './command-palette'

const ALL_AVAILABLE = {
  togglePanel: true,
  navPrev: true,
  navNext: true,
  navPrevUnread: true,
  navNextUnread: true,
} as const

describe('command-palette: grouping, filtering, availability and stable active ID (docs/ui.md §9)', () => {
  it('groups loaded channels, topics and available actions with platform-specific shortcut hints', () => {
    const macItems = buildPaletteItems({
      channels: [
        { id: 'c1', name: 'general', unread: false },
        { id: 'c2', name: 'design', unread: true },
      ],
      topics: [{ topicId: 't1', name: 'リリース準備', channelName: 'general' }],
      panelOpen: false,
      availability: ALL_AVAILABLE,
      platform: 'mac',
    })

    const { groups, flat } = filterAndGroupPaletteItems(macItems, '')
    expect(groups.map((g) => g.title)).toEqual(['チャンネル', 'トピック', '操作'])
    expect(groups[0].items.map((i) => i.label)).toEqual(['# general', '# design'])
    expect(groups[1].items.map((i) => i.label)).toEqual(['リリース準備'])
    expect(groups[2].items.find((i) => i.id === 'action:toggle-panel')?.shortcut).toBe('⌘.')
    expect(groups[2].items.find((i) => i.id === 'action:open-shortcuts')?.shortcut).toBe('⌘/')
    expect(flat.length).toBe(groups.reduce((n, g) => n + g.items.length, 0))

    // Unavailable actions are omitted from the palette
    const otherItems = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
      },
      platform: 'other',
    })
    const otherGrouped = filterAndGroupPaletteItems(otherItems, '')
    expect(otherGrouped.groups.map((g) => g.title)).toEqual(['操作'])
    expect(otherGrouped.flat.map((i) => i.id)).toEqual(['action:open-shortcuts'])
    expect(otherGrouped.flat[0].shortcut).toBe('Ctrl+/')
  })

  it('filters across labels, details and keywords without omitting matching groups', () => {
    const items = buildPaletteItems({
      channels: [
        { id: 'c1', name: 'general' },
        { id: 'c2', name: 'random' },
      ],
      topics: [{ topicId: 't1', name: '週次MTG', channelName: 'general' }],
      panelOpen: true,
      availability: ALL_AVAILABLE,
      platform: 'mac',
    })

    expect(filterAndGroupPaletteItems(items, 'general').groups.map((g) => g.title)).toEqual([
      'チャンネル',
      'トピック',
    ])
    expect(filterAndGroupPaletteItems(items, 'パネル').flat.map((i) => i.label)).toEqual(['パネルを閉じる'])
    expect(filterAndGroupPaletteItems(items, '存在しない').flat).toEqual([])
  })

  it('keeps the active option by ID across live insertions/removals and wraps cleanly', () => {
    const initial = buildPaletteItems({
      channels: [
        { id: 'c1', name: 'general' },
        { id: 'c2', name: 'design' },
        { id: 'c3', name: 'random' },
      ],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
      },
      platform: 'mac',
    })

    expect(stepPaletteActiveId(initial, 'channel:c1', 'next')).toBe('channel:c2')
    expect(stepPaletteActiveId(initial, 'channel:c1', 'prev')).toBe('action:open-shortcuts')
    expect(stepPaletteActiveId(initial, null, 'next')).toBe('channel:c1')
    expect(stepPaletteActiveId(initial, null, 'prev')).toBe('action:open-shortcuts')
    expect(stepPaletteActiveId([], null, 'next')).toBeNull()

    // Insert a new channel above c2: active item stays c2
    const inserted = buildPaletteItems({
      channels: [
        { id: 'c0', name: 'announcements' },
        { id: 'c1', name: 'general' },
        { id: 'c2', name: 'design' },
        { id: 'c3', name: 'random' },
      ],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
      },
      platform: 'mac',
    })
    expect(resolveActivePaletteItem(inserted, 'channel:c2')?.id).toBe('channel:c2')

    // Removing the active item clears the active selection instead of falling back to the first item
    const removed = inserted.filter((item) => item.id !== 'channel:c2')
    expect(resolveActivePaletteItem(removed, 'channel:c2')).toBeNull()
    expect(resolveActivePaletteItem(removed, null)).toBeNull()
    expect(resolveActivePaletteItem([], 'channel:c2')).toBeNull()
  })
})
