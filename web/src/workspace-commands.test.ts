import { describe, expect, it, vi } from 'vitest'
import {
  buildWorkspacePaletteItems,
  dispatchWorkspacePaletteCommand,
  dispatchWorkspaceShortcut,
  resolveWorkspaceCommandPlan,
  type WorkspaceCommandActions,
  type WorkspaceCommandSnapshot,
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
    drawerOpen: false,
    searchOpen: false,
    messageRowFocused: false,
    canFocusComposer: true,
    platform: 'mac',
    ...overrides,
  }
}

describe('workspace-commands: shared availability and dispatch for palette and keyboard (#215)', () => {
  it('omits Unread navigation from palette and does not consume Alt+Shift+↑/↓ when no Unread target exists', () => {
    const snapshot = makeSnapshot()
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
      dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true }, snapshot, actions),
    ).toBe(false)
    expect(
      dispatchWorkspaceShortcut({ key: 'ArrowUp', altKey: true, shiftKey: true }, snapshot, actions),
    ).toBe(false)
    expect(actions.selectChannel).not.toHaveBeenCalled()
    expect(actions.selectTopic).not.toHaveBeenCalled()
  })

  it('offers Unread navigation and consumes Alt+Shift+↓ when an Unread target exists', () => {
    const snapshot = makeSnapshot({
      columnNav: {
        channels: [{ id: 'c1' }, { id: 'c2' }],
        selectedChannelId: 'c1',
        channelUnreadCount: (id) => (id === 'c2' ? 2 : 0),
      },
    })
    const actions = makeActions()

    const items = buildWorkspacePaletteItems(snapshot)
    expect(items.find((i) => i.id === 'action:nav-next-unread')).toBeDefined()
    expect(items.find((i) => i.id === 'action:nav-prev-unread')).toBeDefined()

    expect(
      dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true, shiftKey: true }, snapshot, actions),
    ).toBe(true)
    expect(actions.selectChannel).toHaveBeenCalledWith('c2')
  })

  it('does not offer toggle-panel or consume ⌘. when panel toggle is unavailable', () => {
    const snapshot = makeSnapshot({ canTogglePanel: false })
    const actions = makeActions()

    const items = buildWorkspacePaletteItems(snapshot)
    expect(items.find((i) => i.id === 'action:toggle-panel')).toBeUndefined()

    expect(dispatchWorkspaceShortcut({ key: '.', metaKey: true }, snapshot, actions)).toBe(false)
    expect(actions.togglePanel).not.toHaveBeenCalled()

    expect(dispatchWorkspacePaletteCommand({ kind: 'toggle-panel' }, snapshot, actions)).toBe(false)
    expect(actions.closePalette).toHaveBeenCalledTimes(1)
    expect(actions.togglePanel).not.toHaveBeenCalled()
  })

  it('skips collapsed sections during keyboard and palette column navigation', () => {
    const snapshot = makeSnapshot({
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

    expect(dispatchWorkspaceShortcut({ key: 'ArrowDown', altKey: true }, snapshot, actions)).toBe(true)
    expect(actions.selectChannel).toHaveBeenCalledWith('c2')
  })

  it('handles Esc layer priority (drawer -> panel -> search -> message row) and returns false when idle', () => {
    const actions = makeActions()
    expect(dispatchWorkspaceShortcut({ key: 'Escape' }, makeSnapshot(), actions)).toBe(false)

    expect(dispatchWorkspaceShortcut({ key: 'Escape' }, makeSnapshot({ drawerOpen: true, panelOpen: true }), actions)).toBe(true)
    expect(actions.closeDrawer).toHaveBeenCalledTimes(1)
    expect(actions.closePanel).not.toHaveBeenCalled()

    expect(dispatchWorkspaceShortcut({ key: 'Escape' }, makeSnapshot({ panelOpen: true, searchOpen: true }), actions)).toBe(true)
    expect(actions.closePanel).toHaveBeenCalledTimes(1)
    expect(actions.closeSearch).not.toHaveBeenCalled()

    expect(dispatchWorkspaceShortcut({ key: 'Escape' }, makeSnapshot({ searchOpen: true }), actions)).toBe(true)
    expect(actions.closeSearch).toHaveBeenCalledTimes(1)

    expect(dispatchWorkspaceShortcut({ key: 'Escape' }, makeSnapshot({ messageRowFocused: true }), actions)).toBe(true)
    expect(actions.focusComposer).toHaveBeenCalledTimes(1)
  })
})
