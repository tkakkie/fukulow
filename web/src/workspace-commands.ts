/**
 * Workspace command controller (`docs/ui.md` §9): computes shared command availability,
 * builds command palette entries, and dispatches both palette selections and global shortcuts
 * so unavailable commands are never offered and never consume keyboard events.
 */
import {
  buildColumnNavItems,
  stepColumnNav,
  type ColumnNavGroupInput,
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

export type WorkspaceColumnNavContext = {
  readonly organizationUnavailable: boolean
  readonly columnNav: ColumnNavInput
  readonly currentTarget: {
    readonly channelId: string | null
    readonly topicId: string | null
  }
}

export type WorkspaceLayerState = {
  readonly drawerOpen: boolean
  readonly panelOpen: boolean
  readonly searchOpen: boolean
  readonly messageRowFocused: boolean
  readonly canFocusComposer: boolean
}

export type WorkspaceCommandSnapshot = WorkspaceColumnNavContext & {
  readonly channels: readonly PaletteChannelInput[]
  readonly topics: readonly PaletteTopicInput[]
  readonly channelMute?: PaletteActionAvailability['channelMute']
  readonly canOpenSaved?: boolean
  readonly canTogglePanel: boolean
  readonly canCopyMessageLink?: boolean
  readonly canQuoteMessage?: boolean
  readonly canJumpFirstUnread?: boolean
  readonly panelOpen: boolean
  readonly platform: KeymapPlatform
}

export type WorkspaceShortcutContext = {
  readonly platform: KeymapPlatform
  readonly getColumnNav: (includeUnread: boolean) => WorkspaceColumnNavContext
  readonly canTogglePanel: () => boolean
  readonly getLayerState: () => WorkspaceLayerState
}

export type WorkspaceCommandActions = {
  readonly openPalette: () => void
  readonly closePalette: () => void
  readonly openSaved?: () => void
  readonly setChannelMuted?: (channelId: string, muted: boolean) => void
  readonly openShortcuts: () => void
  readonly copyMessageLink?: () => void
  readonly quoteMessage?: () => void
  readonly jumpFirstUnread?: () => void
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

export type WorkspaceColumnNavInput = {
  readonly organizationUnavailable: boolean
  readonly routeChannelId: string | null
  readonly selectedId: string | null
  readonly selectedChannelId?: string
  readonly routeTopicId: string | null
  readonly channels: readonly { readonly id: string }[]
  readonly sectionGroups?: readonly ColumnNavGroupInput[]
  readonly collapsedSections: Readonly<Record<string, boolean>>
  readonly currentTopics?: readonly { readonly topicId: string }[]
  readonly dmChannelIds: readonly string[]
  readonly includeUnread: boolean
  readonly channelUnreadCounts?: Readonly<Record<string, number | null>>
  readonly topicUnreadCounts?: ColumnNavInput['topicUnreadCounts']
  readonly channelMentionUnreadCount?: ColumnNavInput['channelMentionUnreadCount']
  readonly mutedChannelIds?: ColumnNavInput['mutedChannelIds']
}

export type WorkspaceCommandChannelInput = {
  readonly id: string
  readonly name: string
}

export type WorkspaceCommandDmInput = {
  readonly identity: {
    readonly id: string
    readonly peer: { readonly name: string; readonly active: boolean }
  }
  readonly baseline?: { readonly unread_count?: number } | null
}

export type WorkspaceCommandTopicInput = {
  readonly topicId: string
  readonly baseline?: { readonly summary: { readonly name: string } } | null
}

export type WorkspaceCommandSelectedInput =
  | { readonly id: string; readonly kind: 'channel'; readonly name: string }
  | { readonly id: string; readonly kind: 'dm' }

export type WorkspaceCommandSnapshotInput = Omit<
  WorkspaceColumnNavInput,
  'channels' | 'currentTopics' | 'dmChannelIds' | 'selectedChannelId' | 'includeUnread'
> & {
  readonly channels: readonly WorkspaceCommandChannelInput[]
  readonly dmRows?: readonly WorkspaceCommandDmInput[]
  readonly selected?: WorkspaceCommandSelectedInput
  readonly currentTopics?: readonly WorkspaceCommandTopicInput[]
  readonly channelUnreadCounts?: Readonly<Record<string, number | null>>
  readonly channelMute?: PaletteActionAvailability['channelMute']
  readonly canOpenSaved?: boolean
  readonly canTogglePanel: boolean
  readonly canCopyMessageLink?: boolean
  readonly canQuoteMessage?: boolean
  readonly canJumpFirstUnread?: boolean
  readonly panelOpen: boolean
  readonly platform: KeymapPlatform
}

function lookupUnreadCount(
  counts: Readonly<Record<string, number | null>> | undefined,
  channelId: string,
): number | null {
  return counts && Object.hasOwn(counts, channelId) ? (counts[channelId] ?? null) : null
}

/** Builds column-navigation context from plain workspace state without reading component state. */
export function buildColumnNavContext(input: WorkspaceColumnNavInput): WorkspaceColumnNavContext {
  const activeChannelId = input.routeChannelId ?? input.selectedId
  const selectedTopics =
    input.currentTopics && input.selectedChannelId === activeChannelId ? input.currentTopics : []
  const unreadCounts = input.includeUnread ? input.channelUnreadCounts : undefined
  return {
    organizationUnavailable: input.organizationUnavailable,
    columnNav: {
      channels: input.channels,
      sectionGroups: input.sectionGroups,
      collapsedSections: input.collapsedSections,
      selectedChannelId: activeChannelId,
      selectedChannelTopics: selectedTopics,
      dmChannelIds: input.dmChannelIds,
      ...(input.includeUnread
        ? {
            channelUnreadCount: unreadCounts
              ? (channelId: string) => lookupUnreadCount(unreadCounts, channelId)
              : undefined,
            topicUnreadCounts: input.topicUnreadCounts ?? {},
            channelMentionUnreadCount: input.channelMentionUnreadCount,
            mutedChannelIds: input.mutedChannelIds,
          }
        : {}),
    },
    currentTarget: { channelId: activeChannelId, topicId: input.routeTopicId },
  }
}

/** Builds a command snapshot (column navigation, palette entries and panel state) from plain inputs. */
export function buildCommandSnapshot(input: WorkspaceCommandSnapshotInput): WorkspaceCommandSnapshot {
  const dmRows = input.dmRows ?? []
  const unreadCounts = input.channelUnreadCounts
  const navContext = buildColumnNavContext({
    organizationUnavailable: input.organizationUnavailable,
    routeChannelId: input.routeChannelId,
    selectedId: input.selectedId,
    selectedChannelId: input.selected?.id,
    routeTopicId: input.routeTopicId,
    channels: input.channels,
    sectionGroups: input.sectionGroups,
    collapsedSections: input.collapsedSections,
    currentTopics: input.currentTopics,
    dmChannelIds: dmRows.map((row) => row.identity.id),
    includeUnread: true,
    channelUnreadCounts: unreadCounts,
    topicUnreadCounts: input.topicUnreadCounts,
    channelMentionUnreadCount: input.channelMentionUnreadCount,
    mutedChannelIds: input.mutedChannelIds,
  })
  const loadedChannels = input.organizationUnavailable
    ? []
    : [
        ...input.channels.map((c) => ({
          id: c.id,
          name: c.name,
          unread: (lookupUnreadCount(unreadCounts, c.id) ?? 0) > 0,
        })),
        ...dmRows.map((row) => ({
          id: row.identity.id,
          name: `${row.identity.peer.name}${row.identity.peer.active ? '' : '（無効）'}`,
          isDm: true,
          unread: (lookupUnreadCount(unreadCounts, row.identity.id) ?? row.baseline?.unread_count ?? 0) > 0,
        })),
      ]
  const selected = input.selected
  const loadedTopics =
    input.organizationUnavailable || !selected || selected.kind !== 'channel' || !input.currentTopics
      ? []
      : input.currentTopics.map((t) => ({
          topicId: t.topicId,
          name: t.baseline?.summary.name ?? '',
          channelName: selected.name,
          unread: (input.topicUnreadCounts?.[t.topicId]?.unreadCount ?? 0) > 0,
        }))
  return {
    ...navContext,
    channels: loadedChannels,
    topics: loadedTopics,
    channelMute: input.channelMute,
    canOpenSaved: input.canOpenSaved,
    canTogglePanel: input.canTogglePanel,
    canCopyMessageLink: input.canCopyMessageLink,
    canQuoteMessage: input.canQuoteMessage,
    canJumpFirstUnread: input.canJumpFirstUnread,
    panelOpen: input.panelOpen,
    platform: input.platform,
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
      channelMute: snapshot.organizationUnavailable ? undefined : snapshot.channelMute,
      openSaved: Boolean(snapshot.canOpenSaved && !snapshot.organizationUnavailable),
      togglePanel: snapshot.canTogglePanel,
      copyMessageLink: Boolean(snapshot.canCopyMessageLink),
      quoteMessage: Boolean(snapshot.canQuoteMessage),
      navPrev: prev !== null,
      navNext: next !== null,
      navPrevUnread: prevUnread !== null,
      navNextUnread: nextUnread !== null,
      jumpFirstUnread: Boolean(snapshot.canJumpFirstUnread),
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
    case 'set-channel-mute': {
      const current = plan.availability.channelMute
      if (!current || current.channelId !== command.channelId || current.muted === command.muted || !actions.setChannelMuted) return false
      actions.setChannelMuted(command.channelId, command.muted)
      return true
    }
    case 'open-saved':
      if (!plan.availability.openSaved || !actions.openSaved) return false
      actions.openSaved()
      return true
    case 'toggle-panel':
      if (!plan.availability.togglePanel) return false
      actions.togglePanel()
      return true
    case 'open-shortcuts':
      actions.openShortcuts()
      return true
    case 'copy-message-link':
      if (!plan.availability.copyMessageLink || !actions.copyMessageLink) return false
      actions.copyMessageLink()
      return true
    case 'quote-message':
      if (!plan.availability.quoteMessage || !actions.quoteMessage) return false
      actions.quoteMessage()
      return true
    case 'nav-prev':
      return navigateColumnTarget(plan.navTargets.prev, actions)
    case 'nav-next':
      return navigateColumnTarget(plan.navTargets.next, actions)
    case 'nav-prev-unread':
      return navigateColumnTarget(plan.navTargets.prevUnread, actions)
    case 'nav-next-unread':
      return navigateColumnTarget(plan.navTargets.nextUnread, actions)
    case 'jump-first-unread':
      if (!plan.availability.jumpFirstUnread || !actions.jumpFirstUnread) return false
      actions.jumpFirstUnread()
      return true
  }
}

/**
 * Dispatches a global window keyboard event using the shared command availability.
 * Matches the key against the keymap first and queries only the state needed by the matched shortcut.
 * Returns `true` only when an available command handled the event (caller should `preventDefault`).
 */
export function dispatchWorkspaceShortcut(
  event: KeyEventLike,
  context: WorkspaceShortcutContext,
  actions: WorkspaceCommandActions,
): boolean {
  const shortcut = matchGlobalShortcut(event, context.platform)
  if (!shortcut) return false

  switch (shortcut) {
    case 'open-palette':
      actions.openPalette()
      return true
    case 'open-shortcuts':
      actions.openShortcuts()
      return true
    case 'toggle-panel':
      if (!context.canTogglePanel()) return false
      actions.togglePanel()
      return true
    case 'nav-prev':
    case 'nav-next': {
      const nav = context.getColumnNav(false)
      const navItems = nav.organizationUnavailable ? [] : buildColumnNavItems(nav.columnNav)
      return navigateColumnTarget(
        stepColumnNav(navItems, nav.currentTarget, shortcut === 'nav-prev' ? 'prev' : 'next', false),
        actions,
      )
    }
    case 'nav-prev-unread':
    case 'nav-next-unread': {
      const nav = context.getColumnNav(true)
      const navItems = nav.organizationUnavailable ? [] : buildColumnNavItems(nav.columnNav)
      return navigateColumnTarget(
        stepColumnNav(navItems, nav.currentTarget, shortcut === 'nav-prev-unread' ? 'prev' : 'next', true),
        actions,
      )
    }
    case 'close-layer': {
      const layers = context.getLayerState()
      if (layers.drawerOpen) {
        actions.closeDrawer()
        return true
      }
      if (layers.panelOpen) {
        actions.closePanel()
        return true
      }
      if (layers.searchOpen) {
        actions.closeSearch()
        return true
      }
      if (layers.messageRowFocused && layers.canFocusComposer) {
        actions.focusComposer()
        return true
      }
      return false
    }
  }
}
