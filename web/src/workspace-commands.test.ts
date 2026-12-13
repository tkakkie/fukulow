import { describe, expect, it, vi } from 'vitest'
import {
  buildColumnNavContext,
  buildCommandSnapshot,
  buildWorkspacePaletteItems,
  dispatchWorkspacePaletteCommand,
  dispatchWorkspaceShortcut,
  resolveWorkspaceCommandPlan,
  type WorkspaceCommandActions,
  type WorkspaceCommandSnapshot,
  type WorkspaceLayerState,
  type WorkspaceShortcutContext,
} from './workspace-commands'

function makeActions(): WorkspaceCommandActions {
  return {
    openPalette: vi.fn(),
    closePalette: vi.fn(),
    openShortcuts: vi.fn(),
    togglePanel: vi.fn(),
    closePanel: vi.fn(),
    closeDrawer: vi.fn(),
    closeSearch: vi.fn(),
    focusComposer: vi.fn(),
    selectChannel: vi.fn(),
    selectTopic: vi.fn(),
  }
}

function makeSnapshot(overrides: Partial<WorkspaceCommandSnapshot> = {}): WorkspaceCommandSnapshot {
  return {
    organizationUnavailable: false,
    channels: [
      { id: 'c1', name: 'general', unread: false },
      { id: 'c2', name: 'design', unread: false },
    ],
    topics: [],
    columnNav: {
      channels: [{ id: 'c1' }, { id: 'c2' }],
      selectedChannelId: 'c1',
      selectedChannelTopics: [],
    },
    currentTarget: { channelId: 'c1', topicId: null },
    canTogglePanel: true,
    panelOpen: false,
    platform: 'mac',
    ...overrides,
  }
}

function makeShortcutContext(
  snapshotOverrides: Partial<WorkspaceCommandSnapshot> = {},
  layerOverrides: Partial<WorkspaceLayerState> = {},
): WorkspaceShortcutContext {
  const snapshot = makeSnapshot(snapshotOverrides)
  return {
    platform: snapshot.platform,
    getColumnNav: (includeUnread) => ({
      organizationUnavailable: snapshot.organizationUnavailable,
      columnNav: includeUnread
        ? snapshot.columnNav
        : {
            ...snapshot.columnNav,
            channelUnreadCount: undefined,
            topicUnreadCounts: undefined,
          },
      currentTarget: snapshot.currentTarget,
    }),
    canTogglePanel: () => snapshot.canTogglePanel,
    getLayerState: () => ({
      drawerOpen: false,
      panelOpen: snapshot.panelOpen,
      searchOpen: false,
      messageRowFocused: false,
      canFocusComposer: true,
      ...layerOverrides,
    }),
  }
}

describe('workspace-commands: shared availability and dispatch for palette and keyboard (#215)', () => {
  it('omits Unread navigation from palette and does not consume Alt+Shift+↑/↓ when no Unread target exists', () => {
    const snapshot = makeSnapshot()
    const context = makeShortcutContext()
    const actions = makeActions()

    const plan = resolveWorkspaceCommandPlan(snapshot)
    expect(plan.availability.navPrev).toBe(true)
    expect(plan.availability.navNext).toBe(true)
    expect(plan.availability.navPrevUnread).toBe(false)
    expect(plan.availability.navNextUnread).toBe(false)

    const items = buildWorkspacePaletteItems(snapshot)
    expect(items.find((i) => i.id === 'action:nav-prev-unread')).toBeUndefined()
    expect(items.find((i) => i.id === 'action:nav-next-unread')).toBeUndefined()
    expect(items.find((i) => i.id === 'action:nav-next')).toBeDefined()

    expect(
      dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true }, context, actions),
    ).toBe(false)
    expect(
      dispatchWorkspaceShortcut({ key: 'ArrowUp', altKey: true, shiftKey: true }, context, actions),
    ).toBe(false)
    expect(actions.selectChannel).not.toHaveBeenCalled()
    expect(actions.selectTopic).not.toHaveBeenCalled()
  })

  it('offers Unread navigation and consumes Alt+Shift+↓ when an Unread target exists', () => {
    const overrides: Partial<WorkspaceCommandSnapshot> = {
      columnNav: {
        channels: [{ id: 'c1' }, { id: 'c2' }],
        selectedChannelId: 'c1',
        channelUnreadCount: (id) => (id === 'c2' ? 2 : 0),
      },
    }
    const snapshot = makeSnapshot(overrides)
    const context = makeShortcutContext(overrides)
    const actions = makeActions()

    const items = buildWorkspacePaletteItems(snapshot)
    expect(items.find((i) => i.id === 'action:nav-next-unread')).toBeDefined()
    expect(items.find((i) => i.id === 'action:nav-prev-unread')).toBeDefined()

    expect(
      dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true }, context, actions),
    ).toBe(true)
    expect(actions.selectChannel).toHaveBeenCalledWith('c2')
  })

  it('does not offer toggle-panel or consume ⌘. when panel toggle is unavailable', () => {
    const snapshot = makeSnapshot({ canTogglePanel: false })
    const context = makeShortcutContext({ canTogglePanel: false })
    const actions = makeActions()

    const items = buildWorkspacePaletteItems(snapshot)
    expect(items.find((i) => i.id === 'action:toggle-panel')).toBeUndefined()

    expect(dispatchWorkspaceShortcut({ key: '.', metaKey: true }, context, actions)).toBe(false)
    expect(actions.togglePanel).not.toHaveBeenCalled()

    expect(dispatchWorkspacePaletteCommand({ kind: 'toggle-panel' }, snapshot, actions)).toBe(false)
    expect(actions.closePalette).toHaveBeenCalledTimes(1)
    expect(actions.togglePanel).not.toHaveBeenCalled()
  })

  it('skips collapsed sections during keyboard and palette column navigation', () => {
    const context = makeShortcutContext({
      columnNav: {
        channels: [{ id: 'c1' }, { id: 'c-hidden' }, { id: 'c2' }],
        sectionGroups: [
          { id: 's1', channels: [{ id: 'c1' }] },
          { id: 's2', channels: [{ id: 'c-hidden' }] },
          { id: null, channels: [{ id: 'c2' }] },
        ],
        collapsedSections: { s2: true },
        selectedChannelId: 'c1',
      },
    })
    const actions = makeActions()

    expect(dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true }, context, actions)).toBe(true)
    expect(actions.selectChannel).toHaveBeenCalledWith('c2')
  })

  it('handles Esc layer priority (drawer -> panel -> search -> message row) and returns false when idle', () => {
    const actions = makeActions()
    expect(dispatchWorkspaceShortcut({ key: 'Escape' }, makeShortcutContext(), actions)).toBe(false)

    expect(
      dispatchWorkspaceShortcut({ key: 'Escape' }, makeShortcutContext({}, { drawerOpen: true, panelOpen: true }), actions),
    ).toBe(true)
    expect(actions.closeDrawer).toHaveBeenCalledTimes(1)
    expect(actions.closePanel).not.toHaveBeenCalled()

    expect(
      dispatchWorkspaceShortcut({ key: 'Escape' }, makeShortcutContext({}, { panelOpen: true, searchOpen: true }), actions),
    ).toBe(true)
    expect(actions.closePanel).toHaveBeenCalledTimes(1)
    expect(actions.closeSearch).not.toHaveBeenCalled()

    expect(
      dispatchWorkspaceShortcut({ key: 'Escape' }, makeShortcutContext({}, { searchOpen: true }), actions),
    ).toBe(true)
    expect(actions.closeSearch).toHaveBeenCalledTimes(1)

    expect(
      dispatchWorkspaceShortcut({ key: 'Escape' }, makeShortcutContext({}, { messageRowFocused: true }), actions),
    ).toBe(true)
    expect(actions.focusComposer).toHaveBeenCalledTimes(1)
  })

  it('matches the keymap before reading snapshot or Unread state so unmatched keys do no snapshot work', () => {
    const channelUnreadCount = vi.fn((id: string) => (id === 'c2' ? 1 : 0))
    const getColumnNav = vi.fn((includeUnread: boolean) => ({
      organizationUnavailable: false,
      columnNav: {
        channels: [{ id: 'c1' }, { id: 'c2' }],
        selectedChannelId: 'c1',
        ...(includeUnread ? { channelUnreadCount } : {}),
      },
      currentTarget: { channelId: 'c1', topicId: null },
    }))
    const canTogglePanel = vi.fn(() => true)
    const getLayerState = vi.fn(() => ({
      drawerOpen: false,
      panelOpen: false,
      searchOpen: false,
      messageRowFocused: false,
      canFocusComposer: true,
    }))
    const context: WorkspaceShortcutContext = {
      platform: 'mac',
      getColumnNav,
      canTogglePanel,
      getLayerState,
    }
    const actions = makeActions()

    // Unmatched ordinary typing key must not query column nav, panel, layers, or Unread state
    expect(dispatchWorkspaceShortcut({ key: 'a' }, context, actions)).toBe(false)
    expect(getColumnNav).not.toHaveBeenCalled()
    expect(canTogglePanel).not.toHaveBeenCalled()
    expect(getLayerState).not.toHaveBeenCalled()
    expect(channelUnreadCount).not.toHaveBeenCalled()

    // ⌘K opens palette without building column nav or Unread state
    expect(dispatchWorkspaceShortcut({ key: 'k', metaKey: true }, context, actions)).toBe(true)
    expect(actions.openPalette).toHaveBeenCalledTimes(1)
    expect(getColumnNav).not.toHaveBeenCalled()
    expect(channelUnreadCount).not.toHaveBeenCalled()

    // Alt+↓ requests column nav without Unread state
    expect(dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true }, context, actions)).toBe(true)
    expect(getColumnNav).toHaveBeenCalledTimes(1)
    expect(getColumnNav).toHaveBeenLastCalledWith(false)
    expect(channelUnreadCount).not.toHaveBeenCalled()

    // Alt+Shift+↓ requests column nav with Unread state
    expect(
      dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true }, context, actions),
    ).toBe(true)
    expect(getColumnNav).toHaveBeenCalledTimes(2)
    expect(getColumnNav).toHaveBeenLastCalledWith(true)
    expect(channelUnreadCount).toHaveBeenCalled()
  })

  it('buildColumnNavContext resolves active Channel, scopes Topics to active Channel, and gates Unread fields', () => {
    const channelUnreadCounts = { c1: 0, c2: 3 }
    const withoutUnread = buildColumnNavContext({
      organizationUnavailable: false,
      routeChannelId: 'c2',
      selectedId: 'c1',
      selectedChannelId: 'c1',
      routeTopicId: 't1',
      channels: [{ id: 'c1' }, { id: 'c2' }],
      collapsedSections: { s1: true },
      currentTopics: [{ topicId: 't1' }],
      dmChannelIds: ['dm1'],
      includeUnread: false,
      channelUnreadCounts,
      topicUnreadCounts: { t1: { unreadCount: 2 } },
    })

    expect(withoutUnread.currentTarget).toEqual({ channelId: 'c2', topicId: 't1' })
    expect(withoutUnread.columnNav.selectedChannelId).toBe('c2')
    expect(withoutUnread.columnNav.selectedChannelTopics).toEqual([])
    expect(withoutUnread.columnNav.dmChannelIds).toEqual(['dm1'])
    expect(withoutUnread.columnNav.channelUnreadCount).toBeUndefined()
    expect(withoutUnread.columnNav.topicUnreadCounts).toBeUndefined()

    const withUnread = buildColumnNavContext({
      organizationUnavailable: false,
      routeChannelId: null,
      selectedId: 'c1',
      selectedChannelId: 'c1',
      routeTopicId: null,
      channels: [{ id: 'c1' }],
      collapsedSections: {},
      currentTopics: [{ topicId: 't1' }],
      dmChannelIds: [],
      includeUnread: true,
      channelUnreadCounts,
    })

    expect(withUnread.currentTarget).toEqual({ channelId: 'c1', topicId: null })
    expect(withUnread.columnNav.selectedChannelTopics).toEqual([{ topicId: 't1' }])
    expect(withUnread.columnNav.channelUnreadCount?.('c1')).toBe(0)
    expect(withUnread.columnNav.channelUnreadCount?.('c2')).toBe(3)
    expect(withUnread.columnNav.channelUnreadCount?.('missing')).toBeNull()
    expect(withUnread.columnNav.topicUnreadCounts).toEqual({})
  })

  it('buildCommandSnapshot maps Channels, active/deactivated DMs, Topics and unavailable/DM guards', () => {
    const baseInput = {
      organizationUnavailable: false,
      routeChannelId: 'c1',
      selectedId: 'c1',
      selected: { id: 'c1', kind: 'channel' as const, name: 'general' },
      routeTopicId: null,
      channels: [
        { id: 'c1', name: 'general' },
        { id: 'c2', name: 'design' },
      ],
      collapsedSections: {},
      currentTopics: [
        { topicId: 't1', baseline: { summary: { name: '計画' } } },
        { topicId: 't2' },
      ],
      dmRows: [
        { identity: { id: 'dm1', peer: { name: '田中', active: true } }, baseline: { unread_count: 1 } },
        { identity: { id: 'dm2', peer: { name: '佐藤', active: false } }, baseline: { unread_count: 0 } },
      ],
      channelUnreadCounts: { c1: null, c2: 2, dm1: null, dm2: null },
      topicUnreadCounts: { t1: { unreadCount: 1 } },
      canTogglePanel: true,
      panelOpen: false,
      platform: 'mac' as const,
    }

    const snapshot = buildCommandSnapshot(baseInput)
    expect(snapshot.channels).toEqual([
      { id: 'c1', name: 'general', unread: false },
      { id: 'c2', name: 'design', unread: true },
      { id: 'dm1', name: '田中', isDm: true, unread: true },
      { id: 'dm2', name: '佐藤（無効）', isDm: true, unread: false },
    ])
    expect(snapshot.columnNav.channelUnreadCount?.('c2')).toBe(2)
    expect(snapshot.columnNav.channelUnreadCount?.('c1')).toBeNull()
    expect(snapshot.topics).toEqual([
      { topicId: 't1', name: '計画', channelName: 'general', unread: true },
      { topicId: 't2', name: '', channelName: 'general', unread: false },
    ])
    expect(snapshot.columnNav.dmChannelIds).toEqual(['dm1', 'dm2'])

    const dmSnapshot = buildCommandSnapshot({
      ...baseInput,
      selected: { id: 'dm1', kind: 'dm' },
    })
    expect(dmSnapshot.topics).toEqual([])

    const unavailableSnapshot = buildCommandSnapshot({
      ...baseInput,
      organizationUnavailable: true,
    })
    expect(unavailableSnapshot.channels).toEqual([])
    expect(unavailableSnapshot.topics).toEqual([])
  })
})

it('Alt+Shift arrows skip a muted Channel and its Topics except rows with Unread Mentions', () => {
  const channels = ['before', 'muted', 'after'].map(id => ({ id }))
  const context = (selected: string, mentioned: boolean): WorkspaceShortcutContext => ({
    ...makeShortcutContext(),
    getColumnNav: includeUnread => buildColumnNavContext({
      organizationUnavailable: false,
      routeChannelId: selected,
      selectedId: selected,
      selectedChannelId: 'muted',
      routeTopicId: null,
      channels,
      collapsedSections: {},
      currentTopics: [{ topicId: 'mention' }, { topicId: 'ordinary' }],
      dmChannelIds: [],
      includeUnread,
      channelUnreadCounts: { before: 3, muted: 3, after: 3 },
      channelMentionUnreadCount: id => mentioned && id === 'muted' ? 1 : 0,
      topicUnreadCounts: { ordinary: { unreadCount: 1 }, mention: { unreadCount: 2, mentionUnreadCount: mentioned ? 1 : 0 } },
      mutedChannelIds: new Set(['muted']),
    }),
  })
  const actions = makeActions()
  const key = (key: string, shiftKey: boolean, from: string, mentioned = false) =>
    dispatchWorkspaceShortcut({ key, altKey: true, shiftKey }, context(from, mentioned), actions)

  expect(key('ArrowDown', true, 'before')).toBe(true)
  expect(actions.selectChannel).toHaveBeenLastCalledWith('after')
  expect(key('ArrowUp', true, 'after')).toBe(true)
  expect(actions.selectChannel).toHaveBeenLastCalledWith('before')
  expect(key('ArrowDown', true, 'muted')).toBe(true)
  expect(actions.selectChannel).toHaveBeenLastCalledWith('after')
  expect(actions.selectTopic).not.toHaveBeenCalled()

  expect(key('ArrowDown', false, 'before')).toBe(true)
  expect(actions.selectChannel).toHaveBeenLastCalledWith('muted')
  expect(key('ArrowDown', false, 'muted')).toBe(true)
  expect(actions.selectTopic).toHaveBeenLastCalledWith('ordinary')
  expect(key('ArrowDown', true, 'before', true)).toBe(true)
  expect(actions.selectChannel).toHaveBeenLastCalledWith('muted')
  expect(key('ArrowDown', true, 'muted', true)).toBe(true)
  expect(actions.selectTopic).toHaveBeenLastCalledWith('mention')
})

it('the Japanese mute palette action has no shortcut and targets the visible Channel state', () => {
  const actions = { ...makeActions(), setChannelMuted: vi.fn() }
  const before = makeSnapshot({ channelMute: { channelId: 'c1', muted: false } })
  const after = makeSnapshot({ channelMute: { channelId: 'c1', muted: true } })
  const item = (snapshot: WorkspaceCommandSnapshot) =>
    buildWorkspacePaletteItems(snapshot).find(i => i.command.kind === 'set-channel-mute')
  expect(item(before)).toMatchObject({ label: 'ミュート' })
  expect(item(after)).toMatchObject({ label: 'ミュートを解除' })
  expect(item(before)?.shortcut).toBeUndefined()
  expect(item(after)?.shortcut).toBeUndefined()
  expect(item(makeSnapshot())).toBeUndefined()
  expect(dispatchWorkspacePaletteCommand(item(before)!.command, after, actions)).toBe(false)
  expect(dispatchWorkspacePaletteCommand(item(before)!.command, before, actions)).toBe(true)
  expect(actions.setChannelMuted).toHaveBeenLastCalledWith('c1', true)
  expect(dispatchWorkspacePaletteCommand(item(after)!.command, after, actions)).toBe(true)
  expect(actions.setChannelMuted).toHaveBeenLastCalledWith('c1', false)
})
