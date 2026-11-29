/**
 * Workspace command controller (`docs/ui.md` §9): computes shared command availability,
 * builds command palette entries, and dispatches both palette selections and global shortcuts
 * so unavailable commands are never offered and never consume keyboard events.
 */
import {
  buildColumnNavItems,
  stepColumnNav,
  type ColumnNavInput,
  type ColumnNavItem,
} from './column-navigation'
import {
  buildPaletteItems,
  type PaletteActionAvailability,
  type PaletteChannelInput,
  type PaletteCommand,
  type PaletteItem,
  type PaletteTopicInput,
} from './command-palette'
import type { KeymapPlatform } from './keymap'
import { matchGlobalShortcut, type KeyEventLike } from './keymap-match'

export type WorkspaceCommandSnapshot = {
  readonly organizationUnavailable: boolean
  readonly channels: readonly PaletteChannelInput[]
  readonly topics: readonly PaletteTopicInput[]
  readonly columnNav: ColumnNavInput
  readonly currentTarget: {
    readonly channelId: string | null
    readonly topicId: string | null
  }
  readonly canTogglePanel: boolean
  readonly panelOpen: boolean
  readonly drawerOpen: boolean
  readonly searchOpen: boolean
  readonly messageRowFocused: boolean
  readonly canFocusComposer: boolean
  readonly platform: KeymapPlatform
}

export type WorkspaceCommandActions = {
  readonly openPalette: () => void
  readonly closePalette: () => void
  readonly openShortcuts: () => void
  readonly togglePanel: () => void
  readonly closePanel: () => void
  readonly closeDrawer: () => void
  readonly closeSearch: () => void
  readonly focusComposer: () => void
  readonly selectChannel: (channelId: string) => void
  readonly selectTopic: (topicId: string) => void
}

export type WorkspaceCommandPlan = {
  readonly availability: PaletteActionAvailability
  readonly navTargets: {
    readonly prev: ColumnNavItem | null
    readonly next: ColumnNavItem | null
    readonly prevUnread: ColumnNavItem | null
    readonly nextUnread: ColumnNavItem | null
  }
}

/** Computes shared command availability and resolved column-navigation destinations. */
export function resolveWorkspaceCommandPlan(snapshot: WorkspaceCommandSnapshot): WorkspaceCommandPlan {
  const navItems = snapshot.organizationUnavailable ? [] : buildColumnNavItems(snapshot.columnNav)
  const prev = stepColumnNav(navItems, snapshot.currentTarget, 'prev', false)
  const next = stepColumnNav(navItems, snapshot.currentTarget, 'next', false)
  const prevUnread = stepColumnNav(navItems, snapshot.currentTarget, 'prev', true)
  const nextUnread = stepColumnNav(navItems, snapshot.currentTarget, 'next', true)

  return {
    availability: {
      togglePanel: snapshot.canTogglePanel,
      navPrev: prev !== null,
      navNext: next !== null,
      navPrevUnread: prevUnread !== null,
      navNextUnread: nextUnread !== null,
    },
    navTargets: { prev, next, prevUnread, nextUnread },
  }
}

/** Builds command palette entries from the current workspace snapshot and shared availability. */
export function buildWorkspacePaletteItems(snapshot: WorkspaceCommandSnapshot): PaletteItem[] {
  const plan = resolveWorkspaceCommandPlan(snapshot)
  return buildPaletteItems({
    channels: snapshot.organizationUnavailable ? [] : snapshot.channels,
    topics: snapshot.organizationUnavailable ? [] : snapshot.topics,
    panelOpen: snapshot.panelOpen,
    availability: plan.availability,
    platform: snapshot.platform,
  })
}

function navigateColumnTarget(target: ColumnNavItem | null, actions: WorkspaceCommandActions): boolean {
  if (!target) return false
  if (target.kind === 'topic') {
    actions.selectTopic(target.topicId)
  } else {
    actions.selectChannel(target.channelId)
  }
  return true
}

/** Dispatches a command chosen from the command palette, sharing availability with keyboard shortcuts. */
export function dispatchWorkspacePaletteCommand(
  command: PaletteCommand,
  snapshot: WorkspaceCommandSnapshot,
  actions: WorkspaceCommandActions,
): boolean {
  actions.closePalette()
  const plan = resolveWorkspaceCommandPlan(snapshot)
  switch (command.kind) {
    case 'select-channel':
      if (snapshot.organizationUnavailable) return false
      actions.selectChannel(command.channelId)
      return true
    case 'select-topic':
      if (snapshot.organizationUnavailable) return false
      actions.selectTopic(command.topicId)
      return true
    case 'toggle-panel':
      if (!plan.availability.togglePanel) return false
      actions.togglePanel()
      return true
    case 'open-shortcuts':
      actions.openShortcuts()
      return true
    case 'nav-prev':
      return navigateColumnTarget(plan.navTargets.prev, actions)
    case 'nav-next':
      return navigateColumnTarget(plan.navTargets.next, actions)
    case 'nav-prev-unread':
      return navigateColumnTarget(plan.navTargets.prevUnread, actions)
    case 'nav-next-unread':
      return navigateColumnTarget(plan.navTargets.nextUnread, actions)
  }
}

/**
 * Dispatches a global window keyboard event using the shared command availability.
 * Returns `true` only when an available command handled the event (caller should `preventDefault`).
 */
export function dispatchWorkspaceShortcut(
  event: KeyEventLike,
  snapshot: WorkspaceCommandSnapshot,
  actions: WorkspaceCommandActions,
): boolean {
  const shortcut = matchGlobalShortcut(event, snapshot.platform)
  if (!shortcut) return false
  const plan = resolveWorkspaceCommandPlan(snapshot)

  switch (shortcut) {
    case 'open-palette':
      actions.openPalette()
      return true
    case 'open-shortcuts':
      actions.openShortcuts()
      return true
    case 'toggle-panel':
      if (!plan.availability.togglePanel) return false
      actions.togglePanel()
      return true
    case 'nav-prev':
      return navigateColumnTarget(plan.navTargets.prev, actions)
    case 'nav-next':
      return navigateColumnTarget(plan.navTargets.next, actions)
    case 'nav-prev-unread':
      return navigateColumnTarget(plan.navTargets.prevUnread, actions)
    case 'nav-next-unread':
      return navigateColumnTarget(plan.navTargets.nextUnread, actions)
    case 'close-layer':
      if (snapshot.drawerOpen) {
        actions.closeDrawer()
        return true
      }
      if (snapshot.panelOpen) {
        actions.closePanel()
        return true
      }
      if (snapshot.searchOpen) {
        actions.closeSearch()
        return true
      }
      if (snapshot.messageRowFocused && snapshot.canFocusComposer) {
        actions.focusComposer()
        return true
      }
      return false
  }
}
