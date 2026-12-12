<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte'
  import type { Navigation } from './navigation'
  import { navigationAdapter } from './navigation.svelte'
  import { MediaQuery } from 'svelte/reactivity'
  import { BREAKPOINT_QUERIES, resolveViewportClass, type ViewportClass } from './breakpoints'
  import type { MentionName } from './mentions'
  import { shouldCloseOnEscape } from './composer-keys'
  import { resolveMemberProfile } from './member-profile'
  import { formatQuotedMessage } from './message-quote'
  import { matchesPaletteQuoteView, type PaletteQuoteView } from './message-quote-composer'
  import { senderName } from './authors'
  import { channelMuteError } from './channel-mute-error'
  import type { Channel, ChannelVisibility, DmDiscovery, Identity, Message, ReactionEmoji, SavedMessage } from './api'
  import type { ChannelCreationBlocked } from './channel-creation'
  import Logo from './Logo.svelte'
  import type { Organization } from './api-schema.d.ts'
  import type { SessionModel } from './auth.svelte'
  import type { PaletteCommand } from './command-palette'
  import CommandPalette from './CommandPalette.svelte'
  import { detectPlatform } from './keymap'
  import { formatAriaLabelWithShortcut } from './keymap-format'
  import ShortcutListDialog from './ShortcutListDialog.svelte'
  import { focusAfterPanelClose } from './dialog-focus'
  import {
    focusIfVisible,
    focusTarget,
    resolveChannelListNavigation,
    resolveSkipLinkTargetId,
    type FocusableTarget,
    type SkipLinkTargetId,
  } from './focus-management'
  import {
    createTopicSummaryFocusController,
    resolveMainTimelineFocusStatus,
  } from './topic-summary-focus'
  import type { membersAdapter } from './members.svelte'
  import SearchBar from './SearchBar.svelte'
  import type { SearchSource } from './search-source'
  import { watchWorkspaceAuthors } from './workspace-authors'
  import {
    buildColumnNavContext,
    buildCommandSnapshot,
    buildWorkspacePaletteItems,
    dispatchWorkspacePaletteCommand,
    dispatchWorkspaceShortcut,
    type WorkspaceCommandActions,
    type WorkspaceCommandSnapshot,
  } from './workspace-commands'
  import { createWorkspaceController } from './workspace-controller'
  import { channelMemberTarget } from './workspace-lifetimes'
  import { resolveReplyTarget, resolveWorkspaceReplyAnchor } from './workspace-replies'
  import { workspaceAnnouncementsAdapter, workspaceLifetimesAdapter, workspaceRepliesAdapter } from './workspace-adapter.svelte'
  import { workspaceSearchAdapter } from './workspace-search.svelte'
  import WorkspaceChannelColumn from './WorkspaceChannelColumn.svelte'
  import WorkspaceMainView from './WorkspaceMainView.svelte'
  import WorkspacePanelContent from './WorkspacePanelContent.svelte'
  import {
    createChannelSelection,
    parsePanelTab,
    parseReplyMessageId,
    resolveMobileLevel,
  } from './workspace-routing'
  import Button from './ui/Button.svelte'
  import CopyLinkDialog from './ui/CopyLinkDialog.svelte'
  import DeleteMessageDialog from './ui/DeleteMessageDialog.svelte'
  import Dialog from './ui/Dialog.svelte'
  import MemberProfilePopover from './ui/MemberProfilePopover.svelte'
  import Panel from './ui/Panel.svelte'
  import ReactionPickerDialog from './ui/ReactionPickerDialog.svelte'
  import ReactorListDialog from './ui/ReactorListDialog.svelte'
  import { canDeleteAnyMessage } from './message-permissions'
  import type { NavigationTarget } from './navigation-url'

  // The session's controllers outlive this component: unmounting it never closes the connection.
  let {
    session,
    navigation,
    members = null,
    organization = null,
    organizations = [],
    selectedOrganizationId = '',
    busy = false,
    authError = '',
    skipTargetId = $bindable<SkipLinkTargetId>('main-content'),
    settingsButtonRef = $bindable<HTMLButtonElement | null>(null),
    resolveSenderName,
    onselectorganization,
    onsettings,
    onsignout,
    onannounce,
    searchSource,
  }: {
    navigation: Navigation
    session: SessionModel
    members?: ReturnType<typeof membersAdapter> | null
    organization?: Identity | null
    organizations?: Organization[]
    selectedOrganizationId?: string
    busy?: boolean
    authError?: string
    skipTargetId?: SkipLinkTargetId
    settingsButtonRef?: HTMLButtonElement | null
    resolveSenderName?: (senderId: string) => string
    onselectorganization?: (id: string) => void
    onsettings?: (e: MouseEvent) => void
    onsignout?: () => void
    onannounce?: (message: string) => void
    searchSource?: SearchSource
  } = $props()

  const channels = $derived(session.channels)
  const creationAccess = $derived(channels.creationAccess)
  const channelCreation = $state({ name: '', visibility: 'public' as ChannelVisibility, error: '',
    permissionError: null as ChannelCreationBlocked['blocked'] | null, busy: false })
  $effect(() => {
    if (creationAccess === 'allowed' && channelCreation.permissionError) channelCreation.permissionError = null
  })
  const creationLifetime = new AbortController()
  onDestroy(() => creationLifetime.abort())
  // One adapter read per derived: every read of the adapter registers a listener effect.
  const s = $derived(channels.state)
  const sectionsState = $derived(session.sections?.state)
  const dmState = $derived(session.dms?.state)
  const channelListStatus = $derived(s.status)
  const startupPending = $derived(s.startupPending)
  const currentOrganizationId = $derived(selectedOrganizationId || organization?.organization.organization_id || '')
  const workspace = createWorkspaceController()
  const lifetimes = workspaceLifetimesAdapter()
  const replies = workspaceRepliesAdapter()
  const nav = navigationAdapter(() => navigation)
  const route = $derived(nav.state.target)
  const routeChannelId = $derived(workspace.channelForRoute(s, route, currentOrganizationId))
  const startupHeader = $derived(s.startupChannel?.channel_id === routeChannelId ? s.startupChannel?.channel : undefined)
  const selectedDm = $derived(dmState?.rows.find(row => row.identity.id === routeChannelId)?.identity)
  const awaitingDmIdentity = $derived(startupHeader?.kind === 'dm' && !selectedDm)
  const selected = $derived.by<Channel | DmDiscovery | undefined>(() => {
    if (awaitingDmIdentity) return
    return selectedDm ?? s.channels.find(c => c.id === routeChannelId)
      ?? (s.openChannel?.id === routeChannelId ? s.openChannel : undefined)
      ?? s.archivedList?.channels.find(c => c.id === routeChannelId)
      ?? (routeChannelId ? {
        id: routeChannelId, kind: 'channel', archived: startupHeader?.archived ?? false,
        name: startupHeader?.name ?? 'チャンネル', visibility: 'public',
        capabilities: { can_add_members: { allowed: false }, can_remove_members: { allowed: false }, can_manage_managers: { allowed: false }, can_leave: { allowed: false }, can_rename: { allowed: false }, can_archive: { allowed: false } },
      } : undefined)
  })
  const selectedChannelId = $derived(selected?.id)
  const conversationName = $derived(selected?.kind === 'dm' ? selected.peer.name : selected?.name ?? '')
  const dmLapsed = $derived(selected?.kind === 'dm' && dmState?.sendBlocks[selected.id] === 'dm_peer_access_lapsed')
  const dmSendDisabled = $derived(selected?.kind === 'dm' && (!selected.peer.active || Boolean(dmState?.sendBlocks[selected.id])))
  const selectedArchived = $derived(selected?.kind === 'channel' && (selected.archived || channels.isArchived(selected.id)))
  const archiveStatePending = $derived(s.openChannelPending && s.openChannel?.id === selected?.id)
  const currentChannel = $derived(routeChannelId ? session.sync.channel(routeChannelId) : null)
  const currentTimeline = $derived(currentChannel ? currentChannel.timeline : null)
  const currentLive = $derived(currentChannel ? currentChannel.live : false)
  const sendDisabled = $derived(dmSendDisabled || selectedArchived || archiveStatePending)
  const reactionAddDisabled = $derived(sendDisabled || Boolean(currentChannel?.revoked))
  const reactionRemoveDisabled = $derived(selectedArchived || archiveStatePending)
  const currentTopics = $derived(selected?.kind === 'channel' ? session.topics(selected.id) : null)
  const currentTopicsState = $derived(currentTopics ? currentTopics.state : null)
  const currentProjection = $derived(selected ? session.topics(selected.id) : null)
  const currentProjectionState = $derived(currentProjection ? currentProjection.state : null)
  const currentReplies = $derived(selected ? session.replies?.(selected.id) ?? null : null)
  const currentRepliesState = $derived(currentReplies ? currentReplies.state : null)
  const currentUnread = $derived(selected ? session.unread?.(selected.id) ?? null : null)
  const selectedChannelUnread = $derived(s.selectedId ? session.unread?.(s.selectedId) ?? null : null)
  const selectedChannelUnreadState = $derived(selectedChannelUnread ? selectedChannelUnread.state : null)
  const channelUnreadCount = (id: string): number | null =>
    session.unread?.(id).state.unreadCount ?? null
  const channelMentionUnreadCount = (id: string): number | null =>
    session.unread?.(id).state.mentionUnreadCount ?? null
  const activeReplyMessageId = $derived(parseReplyMessageId(route?.panel))
  const workspaceSearch = workspaceSearchAdapter({
    getSession: () => session,
    getNavigation: () => navigation,
    getNavState: () => nav.state,
    getRoute: () => route,
    getOrganizationId: () => currentOrganizationId,
    isOrganizationUnavailable: () => organizationUnavailable,
    getSearchSource: () => searchSource,
    getConversation: () => {
      if (!selected || route?.organizationId !== currentOrganizationId || route.channelId !== selected.id ||
        organizationUnavailable || currentChannel?.revoked || currentTimeline?.status === 'unavailable') return null
      if (selected.kind === 'dm' || isKnownChannel(selected.id) || startupHeader || currentTimeline?.status === 'ready') {
        return { id: selected.id, kind: selected.kind }
      }
      return null
    },
    getChannelsState: () => s,
    getDmRows: () => dmState?.rows,
    isDm: (id) => isDm(id),
    isKnownChannel: (id) => isKnownChannel(id),
    selectChannel: (id, result) => handleSelectChannel(id, result),
    closeDrawer: () => { drawerOpen = false },
    onAnnounce: (message) => onannounce?.(message),
    workspace,
    lifetimes,
  })
  const searchView = $derived(workspaceSearch.view)
  const searchRoute = $derived(workspaceSearch.route)
  const search = $derived(workspaceSearch.presentation)
  const searchReply = $derived(workspaceSearch.reply)
  const searchLinkReply = $derived(workspaceSearch.linkReply)
  const messageLinkState = $derived(session.messageLink?.state ?? null)
  const copyLinkDialog = $derived(session.messageLink?.copyDialog ?? null)
  const inMemoryReplyAnchor = $derived(
    replies.resolveInMemory({
      activeReplyMessageId,
      selectedChannelId: selected?.id,
      timelineMessages: () => currentProjectionState?.awaitingConfirmation ? [] : currentTimeline?.messages,
      topicLines: () => currentTopicsState?.lines,
      routedTopicMessages: () => (route?.topicId && currentTopicsState ? currentTopicsState.topic(route.topicId).messages : undefined),
      replies: () => currentRepliesState,
    }),
  )
  const replyTargetState = $derived(resolveReplyTarget(
    searchReply,
    () => searchView,
    () => session.navigationTargets?.state.reply,
    () => activeReplyMessageId,
  ))
  const resolvedReplyAnchor = $derived(resolveWorkspaceReplyAnchor(
    searchReply,
    () => searchView?.reply,
    () => inMemoryReplyAnchor,
    () => replyTargetState.anchor,
  ))
  const allTopicsKnown = $derived(
    currentTopicsState
      ? currentTopicsState.list.asOfSeq !== undefined
        ? !currentTopicsState.list.hasMore
        : currentTopicsState.main.asOfSeq !== undefined && !currentTopicsState.main.hasMore
      : false,
  )
  const resolvedTopicName = $derived(
    route?.topicId
      ? currentTopicsState?.topics.find((t) => t.topicId === route.topicId)?.baseline?.summary.name ||
        session.navigationTargets?.state.topic.name ||
        ''
      : '',
  )
  const organizationUnavailable = $derived(session.sync.unavailable)
  const channelMute = $derived.by(() => {
    const id = selected?.id
    if (selected?.kind !== 'channel' || !id || selectedArchived || archiveStatePending ||
        organizationUnavailable || currentChannel?.revoked || currentTimeline?.status === 'unavailable' ||
        !sectionsState?.groups.some(group => group.channels.some(channel => channel.id === id))) return
    return { channelId: id, muted: sectionsState.mutedChannelIds.has(id) }
  })
  const muteDisabled = $derived(Boolean(sectionsState?.writing || sectionsState?.reconnecting))
  let muteError = $state<string | undefined>()

  $effect(() => {
    // A mute error belongs to the current Organization and Channel.
    void session.sections
    void selected?.id
    muteError = undefined
  })

  async function handleSetChannelMuted(channelId: string, muted: boolean) {
    const sections = session.sections
    if (!sections || channelMute?.channelId !== channelId || muteDisabled) return
    muteError = undefined
    const result = await sections.setChannelMuted(channelId, muted)
    if (session.sections === sections && selected?.id === channelId) {
      muteError = result.ok ? undefined : channelMuteError(result)
    }
  }
  const canDeleteAny = $derived(
    canDeleteAnyMessage({
      channel: selected,
      role: organization?.member.role,
      archived: selectedArchived,
      archiveStatePending,
      unavailable: organizationUnavailable || currentTimeline?.status === 'unavailable' || Boolean(currentChannel?.revoked),
    }),
  )
  const otherOrg = $derived(organizations.find((o) => o.organization_id !== currentOrganizationId))

  const announcements = workspaceAnnouncementsAdapter({ onAnnounce: msg => onannounce?.(msg) })
  const announcementView = $derived(announcements.state)

  let drawerOpen = $state(false)
  let paletteOpen = $state(false)
  let paletteReturnFocusTarget = $state<FocusableTarget | null>(null)
  type PaletteFocusedMessage = {
    channelId: string
    message: Message
    messageTopicId: string | null
    view: PaletteQuoteView
  }
  let paletteFocusedMessage = $state<PaletteFocusedMessage | null>(null)
  let shortcutListOpen = $state(false)
  let reactionPickerTarget = $state<{ channelId: string; messageId: string } | null>(null)
  const reactorListState = $derived(session.reactorList?.state ?? null)

  type ProfilePopoverTarget = {
    readonly token: number
    readonly organizationId: string
    readonly channelId: string
    readonly messageId: string
    readonly messageTopicId: string | null
    readonly openTopicId: string | null
    readonly replyAnchorId: string | null
    readonly surface: 'main' | 'reply'
    readonly memberId: string
    readonly fallbackName?: string
    readonly anchorEl: HTMLElement | null
    readonly openerEl: HTMLElement | null
  }
  let profilePopover = $state<ProfilePopoverTarget | null>(null)
  let profilePopoverToken = 0
  let profilePopoverDmError = $state<string | null>(null)
  let profilePopoverRef = $state<{ closeWithFocusReturn(): void } | null>(null)
  let popoverDmOrigin: { readonly token: number; readonly organizationId: string; allowed: boolean } | null = null
  let mainComposerDisabled = $state(false)
  let replyComposerDisabled = $state(false)

  function resolveWorkspaceMessage(channelId: string, messageId: string): Message | null {
    if (selected?.id !== channelId) return null
    const fromTimeline = currentTimeline?.messages.find(m => m.id === messageId)
    if (fromTimeline) return fromTimeline
    if (currentProjectionState) {
      for (const line of currentProjectionState.lines) {
        if (line.kind === 'message' && line.message.id === messageId) return line.message
      }
    }
    if (route?.topicId && currentTopicsState) {
      const fromTopic = currentTopicsState.topic(route.topicId).messages.find(m => m.id === messageId)
      if (fromTopic) return fromTopic
    }
    if (currentRepliesState) {
      const fromReply = currentRepliesState.messages.find(m => m.id === messageId)
      if (fromReply) return fromReply
      if (currentRepliesState.anchor?.id === messageId) return currentRepliesState.anchor
    }
    if (searchView?.messages) {
      const fromSearch = searchView.messages.find(m => m.id === messageId)
      if (fromSearch) return fromSearch
    }
    if (searchView?.lines) {
      for (const line of searchView.lines) {
        if (line.kind === 'message' && line.message.id === messageId) return line.message
      }
    }
    return null
  }

  const resolvedPickerMessage = $derived(
    reactionPickerTarget ? resolveWorkspaceMessage(reactionPickerTarget.channelId, reactionPickerTarget.messageId) : null,
  )

  function handleOpenReactors(channelId: string, message: Message, emoji: ReactionEmoji) {
    void session.reactorList?.open(channelId, message.id, emoji)
  }

  function handleOpenReactionPicker(channelId: string, message: Message) {
    if (!session.reactions?.writesEnabled || reactionAddDisabled || message.deleted) return
    reactionPickerTarget = { channelId, messageId: message.id }
  }

  let pendingDeleteAfter = $state<(() => void) | null>(null)
  const deleteDialogState = $derived(session.messageDelete?.writesEnabled ? session.messageDelete.state : null)
  const pendingEditSwitch = $derived(session.messageEdit?.writesEnabled ? session.messageEdit.pendingSwitch : null)

  function handleRequestDelete(
    channelId: string,
    message: Message,
    sender: string,
    afterDelete: () => void,
  ) {
    if (!session.messageDelete?.writesEnabled) return
    pendingDeleteAfter = afterDelete
    session.messageDelete.open(channelId, message, sender)
  }

  async function handleConfirmDelete() {
    if (!session.messageDelete?.writesEnabled || selectedArchived) return
    const after = pendingDeleteAfter
    const res = await session.messageDelete.confirm()
    if (res.ok) {
      pendingDeleteAfter = null
      after?.()
    }
  }

  function handleCancelDelete() {
    if (session.messageDelete?.cancel()) {
      pendingDeleteAfter = null
    }
  }

  function isAuthorizedPopoverDmHandoff(): boolean {
    const channelId = s.selectedId
    if (!channelId || !popoverDmOrigin || !popoverDmOrigin.allowed || !profilePopover) return false
    if (
      popoverDmOrigin.token !== profilePopover.token ||
      popoverDmOrigin.token !== profilePopoverToken ||
      popoverDmOrigin.organizationId !== currentOrganizationId ||
      organizationUnavailable
    ) {
      return false
    }
    return dmState?.selected === channelId || dmState?.recovered === channelId
  }

  $effect(() => {
    void selectedChannelId
    void organizationUnavailable
    session.reactorList?.close()
    reactionPickerTarget = null
    untrack(() => {
      if (!isAuthorizedPopoverDmHandoff()) {
        closeProfilePopover()
      }
    })
    session.messageLink?.dismissCopyDialog()
    session.messageEdit?.onNavigate(selectedChannelId)
    session.messageDelete?.onNavigate(selectedChannelId)
  })

  $effect(() => {
    void nav.state.revision
    session.messageLink?.dismissCopyDialog()
  })

  function isProfilePopoverTargetValid(popover: ProfilePopoverTarget): boolean {
    const dmHandoff = isAuthorizedPopoverDmHandoff()
    if (
      popover.organizationId !== currentOrganizationId ||
      organizationUnavailable ||
      (selectedChannelId !== popover.channelId && !dmHandoff) ||
      (popover.surface === 'main' && (route?.topicId ?? null) !== popover.openTopicId) ||
      searchOpen ||
      (popover.surface === 'reply' &&
        ((!dmHandoff && activeReplyMessageId !== popover.replyAnchorId) ||
          Boolean(currentRepliesState?.moveInvalidated)))
    ) {
      return false
    }
    if (dmHandoff) return true
    const live = resolveWorkspaceMessage(popover.channelId, popover.messageId)
    return Boolean(live && !live.deleted && (live.topic_id ?? null) === popover.messageTopicId)
  }

  $effect(() => {
    const popover = profilePopover
    if (!popover) return
    if (!isProfilePopoverTargetValid(popover)) {
      closeProfilePopover()
    }
  })

  $effect(() => {
    if (
      reactionPickerTarget &&
      (!resolvedPickerMessage || resolvedPickerMessage.deleted || reactionAddDisabled || currentTimeline?.status === 'unavailable')
    ) {
      reactionPickerTarget = null
    }
  })
  let collapsedSections = $state<Record<string, boolean>>({})
  const keymapPlatform = detectPlatform()
  const panelOpen = $derived(!awaitingDmIdentity && !!route?.panel)
  const activePanelTab = $derived(parsePanelTab(route?.panel))
  $effect(() => {
    workspace.syncDmPanel(selected?.kind, () => route?.panel, nav.navigate)
  })
  const phoneQuery = new MediaQuery(BREAKPOINT_QUERIES.phone, false)
  const tabletQuery = new MediaQuery(BREAKPOINT_QUERIES.tablet, false)
  const desktopQuery = new MediaQuery(BREAKPOINT_QUERIES.desktop, true)
  const viewport = $derived<ViewportClass>(
    resolveViewportClass({
      phone: phoneQuery.current,
      tablet: tabletQuery.current,
      desktop: desktopQuery.current,
    }),
  )
  const isPhone = $derived(viewport === 'phone')

  let channelListHeadingRef = $state<HTMLElement | null>(null)
  let mainComposerRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let mainHeadingRef = $state<HTMLElement | null>(null)
  let mainTopicInputRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let mainTimelineRef = $state<{ isPositioning(): boolean; canJumpFirstUnread(): boolean; jumpToFirstUnread(): Promise<boolean>; quoteMessage(message: Message): boolean; insertMention(memberId: string): boolean } | null>(null)
  let replyComposerRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let replyPanelRef = $state<{ quoteMessage(message: Message): boolean; insertMention(memberId: string): boolean } | null>(null)
  let searchInputRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let channelListSearchInputRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let panelSearchInputRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let searchResultsHeadingRef = $state<HTMLElement | null>(null)
  let savedHeadingRef = $state<HTMLElement | null>(null)
  let panelToggleBtn = $state<HTMLButtonElement | null>(null)
  let paletteBtnRef = $state<HTMLButtonElement | null>(null)
  let panelHeadingRef = $state<HTMLElement | null>(null)
  let focusTopicInputNext = false
  let appliedFocusRevision = -1
  let navFocusBaseline: { revision: number; active: Element | null } = { revision: -1, active: null }
  const topicSummaryFocus = createTopicSummaryFocusController()

  const searchState = $derived(workspaceSearch.state)
  const searchOpen = $derived(workspaceSearch.open)
  const savedOpen = $derived(
    Boolean(route?.organizationId === currentOrganizationId && route?.saved && !organizationUnavailable && !searchOpen),
  )
  const effectiveMobileLevel = $derived(awaitingDmIdentity ? 'view' : resolveMobileLevel(route, () => searchOpen))
  const mainViewSelected = $derived(
    !isPhone || effectiveMobileLevel === 'view',
  )
  const currentSkipTargetId = $derived(
    resolveSkipLinkTargetId({
      viewport,
      mobileLevel: effectiveMobileLevel,
      panelOpen,
    }),
  )
  workspaceSearch.mountRouteSync()

  const selectedKind = $derived(selected?.kind)
  const memberTarget = $derived(channelMemberTarget(panelOpen, () => activePanelTab, () => selectedChannelId, () => selectedKind))
  const channelMemberModel = $derived(lifetimes.channelMembers({
    get session() { return session },
    get organizationId() { return currentOrganizationId },
    get channelId() { return memberTarget },
  }))
  $effect(() => {
    const scope = { session, organizationId: currentOrganizationId, channelId: memberTarget }
    const open = scope.session.channelMembers
    return untrack(() => lifetimes.mountChannelMembers(scope, open, () => members?.load()))
  })

  const authorIdentities = $derived(members?.authors.identities)
  const resolveMentionName: MentionName = (id, fallback, mentions) => members?.authors.mentionName(id, fallback, mentions) ?? fallback
  const memberNames = $derived(new Map((members?.state.members ?? []).map(member => [member.id, member.name])))
  // Read projections only when needed so the controller preserves the effect's dependencies.
  $effect(() => {
    watchWorkspaceAuthors({
      topicLines: currentTopicsState?.lines,
      timelineMessages: () => currentProjectionState?.awaitingConfirmation ? [] : currentTimeline?.messages,
      topicId: () => route?.topicId,
      routedTopicMessages: id => currentTopicsState?.topic(id).messages,
      replyMessages: () => currentRepliesState?.messages,
      searchMessages: () => searchView?.messages,
      searchLines: () => searchView?.lines,
      isSearchOpen: () => searchOpen,
      searchHits: () => searchState?.items,
      replyAnchor: () => resolvedReplyAnchor,
      authors: () => members?.authors,
      selectedId: () => selectedChannelId,
    })
  })
  const initialDisplayViewKey = $derived(
    selected && currentChannel && !search
      ? `${currentOrganizationId}:${selected.id}:${route?.topicId ?? ''}`
      : '',
  )
  const activeTopicView = $derived(
    route?.topicId && currentTopicsState ? currentTopicsState.topic(route.topicId) : null,
  )
  const activeViewBaseReady = $derived.by(() => {
    if (!selected || !currentChannel || search || organizationUnavailable) return false
    if (route?.topicId && currentTopics) {
      return Boolean(
        activeTopicView?.initialized &&
          !activeTopicView.notFound &&
          currentTimeline?.status !== 'unavailable' &&
          !currentTopicsState?.unavailable,
      )
    }
    if (currentTimeline?.status !== 'ready' || currentTopicsState?.unavailable || currentProjectionState?.awaitingConfirmation) return false
    if (currentTopics) return currentTopicsState?.main.asOfSeq !== undefined
    return true
  })
  const activeViewUnavailable = $derived(
    Boolean(
      organizationUnavailable ||
        currentTimeline?.status === 'unavailable' ||
        currentTopicsState?.unavailable ||
        (route?.topicId && activeTopicView?.notFound),
    ),
  )
  const initialViewSenderIds = $derived.by((): string[] => {
    if (!initialDisplayViewKey || activeViewUnavailable || !members || resolveSenderName) return []
    const selfId = organization?.member.id ?? ''
    const ids = new Set<string>()
    if (route?.topicId && activeTopicView) {
      for (const message of activeTopicView.messages) {
        if (message.sender !== selfId) ids.add(message.sender)
      }
    } else {
      const lines = currentProjectionState?.lines ?? (currentTimeline?.messages ?? []).map(message => ({ kind: 'message' as const, message }))
      for (const line of lines) {
        if (line.kind === 'message' && line.message.sender !== selfId) ids.add(line.message.sender)
      }
    }
    return [...ids]
  })
  let initialDisplayCompletedKey = $state('')
  let reportedPositioning = $state<{ key: string; positioning: boolean }>({ key: '', positioning: false })
  let reportedFirstUnread = $state<{ key: string; available: boolean }>({ key: '', available: false })
  const canJumpFirstUnread = $derived(
    Boolean(
      !searchOpen &&
        !organizationUnavailable &&
        initialDisplayViewKey &&
        reportedFirstUnread.key === initialDisplayViewKey &&
        reportedFirstUnread.available,
    ),
  )
  const activeViewPositioning = $derived(
    Boolean(
      initialDisplayViewKey &&
        !activeViewUnavailable &&
        (reportedPositioning.key !== initialDisplayViewKey || reportedPositioning.positioning),
    ),
  )
  const awaitingInitialSenders = $derived(
    Boolean(
      initialDisplayViewKey &&
        !activeViewUnavailable &&
        members &&
        !resolveSenderName &&
        initialDisplayCompletedKey !== initialDisplayViewKey &&
        !members.authors.isInitialDisplayReady(
          initialDisplayViewKey,
          initialViewSenderIds.filter(id => !memberNames.has(id)),
        ),
    ),
  )
  const firstDisplayReached = $derived.by(() => {
    if (organizationUnavailable) return false
    if (searchOpen || savedOpen) return true
    if (selected && currentChannel) {
      if (route?.topicId && currentTopics) {
        const topicStatus = session.navigationTargets?.state.topic.status ?? 'idle'
        const terminal = Boolean(
          currentTimeline?.status === 'unavailable' ||
            currentTopicsState?.unavailable ||
            activeTopicView?.notFound ||
            activeTopicView?.error ||
            topicStatus === 'unavailable' ||
            topicStatus === 'error',
        )
        return terminal || (activeViewBaseReady && !awaitingInitialSenders && !activeViewPositioning)
      }
      const terminal = Boolean(
        currentTimeline?.status === 'unavailable' ||
          currentTimeline?.status === 'error' ||
          currentTopicsState?.unavailable ||
          (currentTopics && currentTimeline?.status === 'ready' && currentTopicsState?.main.asOfSeq === undefined && currentTopicsState?.main.error),
      )
      return terminal || (activeViewBaseReady && !awaitingInitialSenders && !activeViewPositioning)
    }
    return channelListStatus === 'ready' || channelListStatus === 'error'
  })
  $effect(() => {
    if (!members) return
    members.authors.syncInitialDisplay(initialDisplayViewKey, awaitingInitialSenders)
    if (initialDisplayViewKey && activeViewBaseReady && !awaitingInitialSenders && initialDisplayCompletedKey !== initialDisplayViewKey) {
      initialDisplayCompletedKey = initialDisplayViewKey
    }
  })
  $effect(() => {
    if (firstDisplayReached) {
      members?.scheduleActivate()
      session.savedMessages?.loadAfterFirstPaint()
    }
  })

  let lastSavedOpenSession: SessionModel | null = null
  let lastSavedOpenState = false
  $effect(() => {
    const currentSession = session
    const isOpen = savedOpen
    if (lastSavedOpenSession !== currentSession) {
      lastSavedOpenSession = currentSession
      lastSavedOpenState = false
    }
    if (isOpen === lastSavedOpenState) return
    lastSavedOpenState = isOpen
    if (isOpen) {
      currentSession.savedMessages?.openView()
      onannounce?.('保存済み')
    } else {
      currentSession.savedMessages?.closeView()
    }
  })

  $effect(() => {
    const saved = session.savedMessages
    if (!savedOpen || !saved) return
    const items = saved.state.items
    if (items.length === 0) return
    const missingChannels: string[] = []
    const missingTopics: Array<{ channelId: string; topicId: string }> = []
    const listSettled = channelListStatus === 'ready' || channelListStatus === 'error'
    for (const item of items) {
      if (item.channel_kind === 'dm') continue
      const channelId = item.message.channel_id
      if (listSettled) {
        const knownChannel =
          s.channels.some((c) => c.id === channelId) ||
          s.archivedList?.channels.some((c) => c.id === channelId) ||
          s.openChannel?.id === channelId
        if (!knownChannel) missingChannels.push(channelId)
      }
      const topicId = item.message.topic_id
      if (topicId) {
        const knownTopic = session.topics(channelId).state.topics.some(
          (t) => t.topicId === topicId && Boolean(t.baseline?.summary.name),
        )
        if (!knownTopic) missingTopics.push({ channelId, topicId })
      }
    }
    if (missingChannels.length > 0 || missingTopics.length > 0) {
      saved.resolveMissingContext(missingChannels, missingTopics)
    }
  })

  function resolveSavedContext(item: SavedMessage): string {
    const channelId = item.message.channel_id
    if (item.channel_kind === 'dm') {
      const peer = dmState?.rows.find((row) => row.identity.id === channelId)?.identity.peer
      if (!peer) return 'ダイレクトメッセージ'
      return `ダイレクトメッセージ: ${peer.name}${peer.active ? '' : '（無効）'}`
    }
    const channelName =
      s.channels.find((c) => c.id === channelId)?.name ??
      s.archivedList?.channels.find((c) => c.id === channelId)?.name ??
      (s.openChannel?.id === channelId ? s.openChannel.name : undefined) ??
      session.savedMessages?.state.resolvedChannelNames.get(channelId)
    const base = channelName ? `# ${channelName}` : 'チャンネル'
    const topicId = item.message.topic_id
    if (!topicId) return base
    const topicName =
      session.topics(channelId).state.topics
        .find((t) => t.topicId === topicId)?.baseline?.summary.name ??
      session.savedMessages?.state.resolvedTopicNames.get(`${channelId}:${topicId}`)
    return topicName ? `${base} › ${topicName}` : base
  }

  function resolveSender(senderId: string): string {
    if (resolveSenderName) return resolveSenderName(senderId)
    const listed = memberNames.get(senderId)
    if (listed !== undefined) return listed
    const identity = authorIdentities?.get(senderId)
    if (identity) return senderName(identity)
    // A pending or failed directory load must not hide the caller's own name.
    if (organization?.member.id === senderId) return organization.member.name
    return senderName(undefined)
  }

  $effect(() => () => announcements.destroy())

  $effect(() => {
    skipTargetId = currentSkipTargetId
  })

  // 10 s loading timeout for Channel list (docs/ui.md §5)
  $effect(() => {
    announcements.syncChannelList(s)
  })

  $effect(() => {
    workspace.observeListDisplay(s, Boolean(sectionsState && sectionsState.generation === undefined &&
      !sectionsState.reconnecting && !sectionsState.error))
  })

  $effect(() => {
    workspace.initialize(s.status, () => currentOrganizationId, () => isPhone ? null : s.selectedId, nav.initialize)
  })

  $effect(() => {
    workspace.syncSelection(
      channelListStatus,
      () => route,
      () => currentOrganizationId,
      // Follow URL changes only. A read of `s` here would rerun on every Channel state change and undo a
      // selection (a created Channel, an opened DM) before it reaches the URL.
      () => untrack(() => s.selectedId),
      channelId => channels.selectHint(channelId),
      startupPending,
    )
  })

  $effect(() => {
    workspace.syncNavigationTargets({
      route,
      organizationId: currentOrganizationId,
      organizationUnavailable: () => organizationUnavailable,
      searchReply: () => searchReply,
      replies: () => currentReplies,
      activeReplyMessageId: () => activeReplyMessageId,
      inMemoryReplyAnchor: () => untrack(() => inMemoryReplyAnchor),
      load: target => session.navigationTargets?.load(target),
    })
  })

  $effect(() => {
    const navState = nav.state
    const target = navState.target?.organizationId === currentOrganizationId ? navState.target : null
    if (!session.messageLink || organizationUnavailable) return
    const startRevision = navState.revision
    const isCurrentRevision = () => navigation.get().revision === startRevision
    session.messageLink.sync(
      target,
      (result) => {
        if (!currentOrganizationId || organizationUnavailable || !isCurrentRevision()) return
        channels.selectHint(result.channelId)
        nav.openSearchResult(currentOrganizationId, result, { replace: true })
      },
      isCurrentRevision,
    )
  })

  workspaceSearch.mountAnchorSync()

  $effect(() => {
    replies.sync({
      replies: currentReplies,
      selected: () => selected,
      activeReplyMessageId: () => activeReplyMessageId,
      state: () => currentRepliesState,
      organizationUnavailable: () => organizationUnavailable,
      timelineStatus: () => currentTimeline?.status,
      resolvedAnchor: () => resolvedReplyAnchor,
    })
  })

  $effect(() => {
    const snap = navigation.get()
    navFocusBaseline = {
      revision: snap.revision,
      active: typeof document !== 'undefined' ? document.activeElement : null,
    }
    topicSummaryFocus.syncNavigation(snap, navigation.getReturningTopicId())
    const unsubscribe = navigation.subscribe(() => {
      const next = navigation.get()
      if (next.revision !== navFocusBaseline.revision) {
        navFocusBaseline = {
          revision: next.revision,
          active: typeof document !== 'undefined' ? document.activeElement : null,
        }
      }
      topicSummaryFocus.syncNavigation(next, navigation.getReturningTopicId())
    })
    return () => {
      unsubscribe()
      topicSummaryFocus.destroy()
    }
  })

  $effect(() => {
    const state = nav.state
    if (state.focus === 'topic-summary') {
      focusTopicInputNext = false
      return
    }
    // Wait for API-owned Channel selection and the rendered destination before focusing.
    if (!state.target || state.target.organizationId !== currentOrganizationId) return
    const revision = state.revision
    if (appliedFocusRevision === revision) return
    void tick().then(() => {
      if (nav.state.revision !== revision || appliedFocusRevision === revision) return
      appliedFocusRevision = revision
      const activeElement = document.activeElement
      if (
        activeElement?.isConnected && activeElement !== document.body && activeElement !== document.documentElement &&
        (state.focus === 'composer-if-unfocused' ||
          (navFocusBaseline.revision === revision && activeElement !== navFocusBaseline.active))
      ) {
        focusTopicInputNext = false
        return
      }
      if (state.focus === 'list') focusIfVisible(channelListHeadingRef)
      else if (state.focus === 'heading') focusTarget(savedOpen ? savedHeadingRef : panelHeadingRef)
      else if (state.focus === 'reply-composer') {
        if (!focusTarget(replyComposerRef ?? document.querySelector<HTMLElement>('#panel-content textarea'))) {
          focusTarget(panelHeadingRef)
        }
      }
      else if (state.focus === 'tab') focusTarget(document.getElementById(`panel-tab-${activePanelTab}`))
      else if (state.focus === 'opener') {
        if (searchOpen) {
          if (!focusTarget(navigation.getOpener()) && !focusTarget(searchInputRef)) {
            focusTarget(searchResultsHeadingRef)
          }
        } else {
          focusAfterPanelClose(navigation.getOpener(), mainComposerRef)
        }
      }
      else {
        const preferTopicInput = focusTopicInputNext
        focusTopicInputNext = false
        if (!(preferTopicInput && focusTarget(mainTopicInputRef))) {
          if (!focusTarget(mainComposerRef) && state.searchResult) focusTarget(mainHeadingRef)
        }
      }
    })
  })

  $effect(() => {
    const state = nav.state
    const returningTopicId = navigation.getReturningTopicId()
    topicSummaryFocus.syncNavigation(state, returningTopicId)
    if (
      state.focus !== 'topic-summary' ||
      !state.target ||
      state.target.organizationId !== currentOrganizationId ||
      !topicSummaryFocus.isPending(state.revision)
    ) {
      return
    }
    if (mainTimelineRef?.isPositioning()) return
    const revision = state.revision
    void currentTimeline?.messages.length
    void currentTopicsState?.lines.length
    const status = resolveMainTimelineFocusStatus({
      channelListStatus,
      hasSelectedTimeline: Boolean(selected && currentChannel && route?.channelId === selected.id && !route?.topicId),
      organizationUnavailable,
      timelineStatus: currentTimeline?.status ?? null,
      hasTopics: Boolean(currentTopics),
      topicsMain: currentTopicsState?.main ?? null,
      topicsUnavailable: Boolean(currentTopicsState?.unavailable),
      topicPendingSend: Boolean(
        returningTopicId &&
          currentTimeline?.pending.some((p) => p.status === 'sending' && !p.replyTo && p.topicId === returningTopicId),
      ),
      awaitingInitialSenders,
      positioning: activeViewPositioning,
    })
    const composer = mainComposerRef
    let cancelled = false
    void tick().then(() => {
      if (cancelled || nav.state.revision !== revision || mainTimelineRef?.isPositioning()) return
      topicSummaryFocus.step({
        revision,
        status,
        findSummary: (topic) => {
          if (activeViewPositioning) return null
          const el = document.querySelector<HTMLElement>(`#main-content [data-topic-id="${CSS.escape(topic)}"]`)
          if (!el || el.closest('[inert], [aria-busy="true"]')) return null
          return el
        },
        composer: mainComposerRef ?? composer,
      })
    })
    return () => {
      cancelled = true
    }
  })

  $effect(() => {
    announcements.syncView({
      selected,
      isChannelListLoading: () => s.status === 'loading' && !startupHeader,
      topicId: () => route?.topicId,
      topicName: () => resolvedTopicName,
      isTopicLoading: () => session.navigationTargets?.state.topic.status === 'loading',
      channelName: () => conversationName,
      unnamedTopic: 'トピック',
    })
  })

  // Track timeline updates for live-message announcements and offline state (docs/ui.md §6)
  $effect(() => {
    announcements.syncTimeline({
      selected,
      topicId: () => route?.topicId,
      timeline: () => currentTimeline,
      activeReplyMessageId: () => activeReplyMessageId,
      replies: () => currentRepliesState,
      live: () => currentLive,
      selfId: () => organization?.member.id,
      resolveSenderName: resolveSender,
      hasCustomSenderName: () => Boolean(resolveSenderName),
      isAuthorPending: id => members?.authors.isPending(id) ?? false,
    })
  })

  const isKnownChannel = (id: string) =>
    s.channels.some(c => c.id === id) ||
    Boolean(s.archivedList?.channels.some(c => c.id === id)) ||
    s.openChannel?.id === id
  const isDm = (id: string) => Boolean(dmState?.rows.some(row => row.identity.id === id))

  const handleSelectChannel = createChannelSelection({
    getOrganizationId: () => currentOrganizationId,
    getSelectedId: () => s.selectedId,
    getNavigation: () => nav,
    selectChannel: (id) => channels.select(id),
    isKnownChannel,
    selectChannelHint: (id) => channels.selectHint(id),
    isDm,
    selectDm: (id) => session.dms?.select(id),
    retryAuthors: () => { members?.authors.retry() },
    getCurrentUnread: () => currentUnread,
    onCloseDrawer: () => { drawerOpen = false },
  })

  function closeProfilePopover() {
    if (!profilePopover) return
    profilePopoverToken += 1
    profilePopover = null
    profilePopoverDmError = null
    if (popoverDmOrigin) {
      popoverDmOrigin.allowed = false
    }
  }

  function handleOpenProfile(
    surface: 'main' | 'reply',
    channelId: string,
    message: Message,
    memberId: string,
    fallbackName: string | undefined,
    opener: HTMLElement | null,
  ) {
    if (!currentOrganizationId || organizationUnavailable || message.deleted) return
    if (profilePopover && opener && profilePopover.openerEl === opener) {
      if (profilePopoverRef) {
        profilePopoverRef.closeWithFocusReturn()
      } else {
        closeProfilePopover()
      }
      return
    }
    profilePopoverToken += 1
    profilePopoverDmError = null
    if (popoverDmOrigin) {
      popoverDmOrigin.allowed = false
    }
    profilePopover = {
      token: profilePopoverToken,
      organizationId: currentOrganizationId,
      channelId,
      messageId: message.id,
      messageTopicId: message.topic_id ?? null,
      openTopicId: route?.topicId ?? null,
      replyAnchorId: surface === 'reply' ? activeReplyMessageId : null,
      surface,
      memberId,
      fallbackName,
      anchorEl: opener,
      openerEl: opener,
    }
  }

  const profilePopoverData = $derived.by(() => {
    if (!profilePopover) return null
    const surfaceComposerDisabled =
      profilePopover.surface === 'reply' ? replyComposerDisabled : mainComposerDisabled
    const composerDisabled = Boolean(
      organizationUnavailable ||
        currentTimeline?.status === 'unavailable' ||
        sendDisabled ||
        searchOpen ||
        surfaceComposerDisabled,
    )
    return resolveMemberProfile({
      memberId: profilePopover.memberId,
      directoryMembers: members?.state.members ?? [],
      authorIdentities,
      fallbackName: profilePopover.fallbackName,
      caller: organization,
      dmAvailable: Boolean(session.dms) && !organizationUnavailable,
      composerDisabled,
    })
  })

  function handleProfileMention() {
    const target = profilePopover
    if (!target) return
    const memberId = target.memberId
    const surface = target.surface
    closeProfilePopover()
    if (surface === 'reply') {
      replyPanelRef?.insertMention(memberId)
    } else {
      mainTimelineRef?.insertMention(memberId)
    }
  }

  function isProfilePopoverCurrent(token: number, organizationId: string): boolean {
    return Boolean(
      profilePopover &&
        profilePopover.token === token &&
        profilePopover.organizationId === organizationId &&
        isProfilePopoverTargetValid(profilePopover),
    )
  }

  async function handleProfileOpenDm() {
    const target = profilePopover
    const dms = session.dms
    if (!target || !dms) return
    const startToken = target.token
    const startOrgId = target.organizationId
    const startChannels = channels
    const origin = { token: startToken, organizationId: startOrgId, allowed: false }
    popoverDmOrigin = origin
    profilePopoverDmError = null
    let navigated = false
    const canSelect = () => {
      const allowed = isProfilePopoverCurrent(startToken, startOrgId)
      origin.allowed = allowed
      if (!allowed && popoverDmOrigin === origin) popoverDmOrigin = null
      return allowed
    }
    await workspace.openDm(
      () => dms.open(target.memberId, false, canSelect),
      () => dms.state.selected,
      () => startChannels.state.selectedId,
      (id) => {
        if (!dms.state.rows.some(row => row.identity.id === id) || dms.state.recoveryPeer) return
        if (
          !origin.allowed ||
          popoverDmOrigin !== origin ||
          profilePopoverToken !== startToken ||
          !isProfilePopoverCurrent(startToken, startOrgId) ||
          currentOrganizationId !== startOrgId ||
          organizationUnavailable
        ) {
          if (popoverDmOrigin === origin) {
            origin.allowed = false
            popoverDmOrigin = null
          }
          return
        }
        popoverDmOrigin = null
        navigated = true
        closeProfilePopover()
        handleSelectChannel(id)
      },
    )
    if (navigated) return
    if (!isProfilePopoverCurrent(startToken, startOrgId)) {
      if (!dms.state.recoveryPeer && popoverDmOrigin === origin) {
        popoverDmOrigin = null
      }
      return
    }
    const err = dms.state.message ?? ''
    if (err) {
      if (!dms.state.recoveryPeer && popoverDmOrigin === origin) {
        popoverDmOrigin = null
      }
      profilePopoverDmError = err
    } else if (!dms.state.recoveryPeer) {
      if (popoverDmOrigin === origin) popoverDmOrigin = null
      closeProfilePopover()
    }
  }

  function handleOpenDm(member: string, renew = false) {
    popoverDmOrigin = null
    return workspace.openDm(
      () => session.dms?.open(member, renew),
      () => session.dms?.state.selected,
      () => channels.state.selectedId,
      handleSelectChannel,
    )
  }
  $effect(() => {
    workspace.syncRecoveredDm(dmState?.recovered, () => s.selectedId, (id) => untrack(() => {
      if (popoverDmOrigin && popoverDmOrigin.organizationId === currentOrganizationId) {
        const origin = popoverDmOrigin
        popoverDmOrigin = null
        if (
          !origin.allowed ||
          profilePopoverToken !== origin.token ||
          !isProfilePopoverCurrent(origin.token, origin.organizationId) ||
          organizationUnavailable
        ) {
          origin.allowed = false
          return
        }
        closeProfilePopover()
      }
      handleSelectChannel(id)
    }))
  })

  function handleSelectTopic(topicId: string) {
    workspace.selectTopic(topicId, {
      selected,
      organizationId: () => currentOrganizationId,
      closeSearch: () => workspaceSearch.model?.close(),
      currentTopicId: () => route?.topicId,
      phone: () => isPhone,
      navigate: nav.navigate,
      unread: () => currentUnread,
      closeDrawer: () => { drawerOpen = false },
    })
  }

  function handleOpenReplies(message: Message, opener?: HTMLElement | null) {
    replies.open(message, anchor => currentReplies?.open(anchor), nav.navigate, opener)
  }

  function handleStartNewTopic() {
    if (!selected || !currentOrganizationId) return
    let navigated = false
    if (route?.topicId) {
      focusTopicInputNext = true
      navigated = Boolean(
        nav.navigate({
          type: 'channel',
          organizationId: currentOrganizationId,
          channelId: selected.id,
        }),
      )
      if (isPhone && route.panel) {
        navigated = Boolean(nav.navigate({ type: 'close' })) || navigated
      }
    } else if (isPhone && panelOpen) {
      focusTopicInputNext = true
      navigated = Boolean(nav.navigate({ type: 'close' }))
    }
    if (!navigated) {
      focusTopicInputNext = false
      void tick().then(() => {
        if (!focusTarget(mainTopicInputRef)) focusTarget(mainComposerRef)
      })
    }
  }

  async function handleCreateChannel(name: string, visibility: ChannelVisibility): Promise<string | ChannelCreationBlocked | null | false> {
    const result = await channels.create(name, visibility, creationLifetime.signal)
    if (!result || creationLifetime.signal.aborted) return false
    if ('blocked' in result) return result
    if ('error' in result) return result.error
    handleSelectChannel(result.channel.id)
    return null
  }

  function openPanel() {
    if (awaitingDmIdentity || selected?.kind === 'dm') return
    const active = typeof document !== 'undefined' ? document.activeElement : null
    const opener = searchOpen
      ? (active instanceof HTMLElement && active !== document.body && active !== document.documentElement
          ? active
          : searchInputRef)
      : panelToggleBtn
    nav.navigate({ type: 'tab', tab: 'topics' }, opener)
  }
  function closePanel() { nav.navigate({ type: 'close' }) }
  function togglePanel() { if (panelOpen) closePanel(); else openPanel() }
  function goToChannelList() {
    const next = resolveChannelListNavigation(viewport)
    drawerOpen = next.drawerOpen
    if (isPhone && nav.navigate({ type: 'list' })) {
      return
    }
    void tick().then(() => {
      focusIfVisible(channelListHeadingRef)
    })
  }

  export function focusSettingsFallback(): boolean {
    if (!(isPhone && effectiveMobileLevel !== 'channels') && focusIfVisible(settingsButtonRef)) {
      return true
    }
    if (isPhone && effectiveMobileLevel === 'panel') {
      if (activeReplyMessageId) {
        if (focusIfVisible(replyComposerRef ?? document.querySelector<HTMLElement>('#panel-content textarea'))) {
          return true
        }
      }
      return focusIfVisible(panelHeadingRef) || focusIfVisible(document.getElementById('panel-content'))
    }
    if (isPhone && effectiveMobileLevel === 'channels') {
      return focusIfVisible(channelListHeadingRef) || focusIfVisible(document.getElementById('channel-content'))
    }
    if (searchOpen) {
      if (focusIfVisible(searchInputRef) || focusIfVisible(searchResultsHeadingRef)) {
        return true
      }
    } else if (savedOpen) {
      if (focusIfVisible(savedHeadingRef)) return true
    } else if (focusIfVisible(mainComposerRef) || focusIfVisible(mainHeadingRef)) {
      return true
    }
    return focusIfVisible(document.getElementById(currentSkipTargetId))
  }

  function handleSubmitSearch(value: string, origin: 'main' | 'channel-list' | 'panel') {
    if (!workspaceSearch.submit(value)) return
    if (origin !== 'main' && searchOpen) {
      void tick().then(() => {
        if (!focusTarget(searchInputRef)) focusTarget(searchResultsHeadingRef)
      })
    }
  }

  function handleCloseSearch() {
    workspaceSearch.close()
    void tick().then(() => {
      if (isPhone && effectiveMobileLevel === 'panel' && focusIfVisible(panelSearchInputRef)) return
      const target =
        isPhone && !route?.channelId
          ? channelListSearchInputRef
          : searchInputRef
      focusTarget(target)
    })
  }

  function handleCopyMessageLink(channelId: string, message: Message, opener?: HTMLElement | null) {
    if (!currentOrganizationId || !session.messageLink || message.deleted) return
    const origin = typeof window !== 'undefined' ? (window.location?.origin ?? '') : ''
    const startRevision = navigation.get().revision
    const startOrganizationId = currentOrganizationId
    void session.messageLink.copyLink({
      origin,
      organizationId: startOrganizationId,
      channelId,
      messageId: message.id,
      createdSeq: message.created_seq,
      deleted: message.deleted,
      opener: opener ?? null,
      isCurrent: () =>
        navigation.get().revision === startRevision &&
        currentOrganizationId === startOrganizationId &&
        !organizationUnavailable,
      onCopied: () => onannounce?.('リンクをコピーしました'),
    })
  }

  function formatQuote(channelId: string, message: Message): string | null {
    if (!currentOrganizationId || organizationUnavailable || message.deleted) return null
    const origin = typeof window !== 'undefined' ? (window.location?.origin ?? '') : ''
    return formatQuotedMessage({
      body: message.body,
      mentions: message.mentions,
      resolveMentionName,
      origin,
      organizationId: currentOrganizationId,
      channelId,
      messageId: message.id,
      createdSeq: message.created_seq,
    })
  }

  function currentPaletteQuoteView(surface: 'main' | 'reply'): PaletteQuoteView {
    return {
      organizationId: currentOrganizationId ?? '',
      channelId: selected?.id ?? '',
      topicId: route?.topicId ?? null,
      replyAnchorId: activeReplyMessageId,
      surface,
      searchOpen,
    }
  }

  $effect(() => {
    const target = paletteFocusedMessage
    if (!target) return
    if (!matchesPaletteQuoteView(target.view, currentPaletteQuoteView(target.view.surface))) {
      paletteFocusedMessage = null
    }
  })

  function canQuotePaletteTarget(target: PaletteFocusedMessage | null): boolean {
    if (!target || !currentOrganizationId || organizationUnavailable || sendDisabled) return false
    if (!matchesPaletteQuoteView(target.view, currentPaletteQuoteView(target.view.surface))) return false
    if (currentTimeline?.status === 'unavailable') return false
    const live = resolveWorkspaceMessage(target.channelId, target.message.id)
    if (!live || live.deleted || (live.topic_id ?? null) !== target.messageTopicId) return false
    const composer = target.view.surface === 'reply' ? replyComposerRef : mainComposerRef
    return Boolean(composer && !composer.disabled)
  }

  function handleQuoteFromPalette(target: PaletteFocusedMessage | null) {
    if (!target || !canQuotePaletteTarget(target)) return
    const live = resolveWorkspaceMessage(target.channelId, target.message.id)
    if (!live || live.deleted || (live.topic_id ?? null) !== target.messageTopicId) return
    if (target.view.surface === 'reply') {
      replyPanelRef?.quoteMessage(live)
    } else {
      mainTimelineRef?.quoteMessage(live)
    }
  }

  function handleNavigateInApp(target: NavigationTarget) {
    drawerOpen = false
    workspaceSearch.model?.close()
    nav.openUrl(target)
  }

  function handleOpenSaved() {
    if (!currentOrganizationId || organizationUnavailable) return
    drawerOpen = false
    workspaceSearch.model?.close()
    const pushed = nav.navigate({ type: 'saved', organizationId: currentOrganizationId })
    if (pushed === false && savedOpen) {
      session.savedMessages?.openView()
      void tick().then(() => { focusTarget(savedHeadingRef) })
    }
  }

  function handleOpenSavedItem(item: SavedMessage) {
    if (!currentOrganizationId || organizationUnavailable) return
    drawerOpen = false
    workspaceSearch.model?.close()
    nav.openUrl({
      organizationId: currentOrganizationId,
      channelId: item.message.channel_id,
      topicId: item.message.topic_id ?? null,
      panel: null,
      messageLink: {
        messageId: item.message.id,
        createdSeq: item.message.created_seq,
      },
    })
  }

  function openPalette(opener: FocusableTarget | null) {
    let focused: PaletteFocusedMessage | null = null
    if (selected && currentOrganizationId && typeof document !== 'undefined') {
      const row = document.activeElement?.closest('.ui-message-row')
      const messageId = row?.closest('[data-message-id]')?.getAttribute('data-message-id')
      if (messageId) {
        const message = resolveWorkspaceMessage(selected.id, messageId)
        const surface: 'main' | 'reply' = row?.closest('#panel-content') ? 'reply' : 'main'
        if (message && !message.deleted) {
          focused = {
            channelId: selected.id,
            message,
            messageTopicId: message.topic_id ?? null,
            view: currentPaletteQuoteView(surface),
          }
        }
      }
    }
    paletteFocusedMessage = focused
    paletteReturnFocusTarget = opener
    paletteOpen = true
  }

  function closePalette() {
    paletteOpen = false
    paletteReturnFocusTarget = null
    paletteFocusedMessage = null
  }

  function captureChannelUnreadCounts(): Record<string, number | null> {
    if (organizationUnavailable) return {}
    const counts: Record<string, number | null> = {}
    for (const c of s.channels) counts[c.id] = channelUnreadCount(c.id)
    for (const group of sectionsState?.groups ?? []) {
      for (const c of group.channels) {
        if (!Object.hasOwn(counts, c.id)) counts[c.id] = channelUnreadCount(c.id)
      }
    }
    for (const row of dmState?.rows ?? []) {
      if (!Object.hasOwn(counts, row.identity.id)) counts[row.identity.id] = channelUnreadCount(row.identity.id)
    }
    return counts
  }

  function getColumnNavContext(includeUnread: boolean) {
    return buildColumnNavContext({
      organizationUnavailable,
      routeChannelId,
      selectedId: s.selectedId,
      selectedChannelId: selected?.id,
      routeTopicId: route?.topicId ?? null,
      channels: s.channels,
      sectionGroups: sectionsState?.groups,
      collapsedSections,
      currentTopics: currentTopicsState?.topics,
      dmChannelIds: (dmState?.rows ?? []).map((row) => row.identity.id),
      includeUnread,
      ...(includeUnread
        ? {
            channelUnreadCounts: captureChannelUnreadCounts(),
            channelMentionUnreadCount,
            mutedChannelIds: sectionsState?.mutedChannelIds,
            topicUnreadCounts: selectedChannelUnreadState?.topics,
          }
        : {}),
    })
  }

  function canTogglePanel(): boolean {
    return Boolean(panelOpen || (selected && currentChannel && selected.kind !== 'dm'))
  }

  function getCommandSnapshot(): WorkspaceCommandSnapshot {
    return buildCommandSnapshot({
      organizationUnavailable,
      routeChannelId,
      selectedId: s.selectedId,
      selected,
      routeTopicId: route?.topicId ?? null,
      channels: s.channels,
      sectionGroups: sectionsState?.groups,
      collapsedSections,
      currentTopics: currentTopicsState?.topics,
      dmRows: dmState?.rows,
      channelUnreadCounts: captureChannelUnreadCounts(),
      channelMentionUnreadCount,
      mutedChannelIds: sectionsState?.mutedChannelIds,
      channelMute: muteDisabled ? undefined : channelMute,
      topicUnreadCounts: selectedChannelUnreadState?.topics,
      canOpenSaved: Boolean(currentOrganizationId && !organizationUnavailable && session.savedMessages),
      canTogglePanel: canTogglePanel(),
      canCopyMessageLink: Boolean(paletteFocusedMessage && currentOrganizationId && !organizationUnavailable),
      canQuoteMessage: canQuotePaletteTarget(paletteFocusedMessage),
      canJumpFirstUnread,
      panelOpen,
      platform: keymapPlatform,
    })
  }

  const commandActions: WorkspaceCommandActions = {
    openPalette: () => openPalette(null),
    closePalette,
    openSaved: handleOpenSaved,
    setChannelMuted: (channelId, muted) => { void handleSetChannelMuted(channelId, muted) },
    openShortcuts: () => { shortcutListOpen = true },
    copyMessageLink: () => {
      const target = paletteFocusedMessage
      if (!target) return
      void handleCopyMessageLink(target.channelId, target.message, paletteReturnFocusTarget instanceof HTMLElement ? paletteReturnFocusTarget : null)
    },
    quoteMessage: () => {
      handleQuoteFromPalette(paletteFocusedMessage)
    },
    jumpFirstUnread: () => {
      void mainTimelineRef?.jumpToFirstUnread().catch(console.error)
    },
    togglePanel,
    closePanel,
    closeDrawer: () => { drawerOpen = false },
    closeSearch: handleCloseSearch,
    focusComposer: () => { focusTarget(mainComposerRef) },
    selectChannel: handleSelectChannel,
    selectTopic: handleSelectTopic,
  }

  const paletteItems = $derived.by(() => {
    if (!paletteOpen) return []
    return buildWorkspacePaletteItems(getCommandSnapshot())
  })

  function runPaletteCommand(command: PaletteCommand) {
    const snapshot = getCommandSnapshot()
    const focused = paletteFocusedMessage
    const returnTarget = paletteReturnFocusTarget
    dispatchWorkspacePaletteCommand(command, snapshot, {
      ...commandActions,
      setChannelMuted: (channelId, muted) => {
        if (returnTarget) focusIfVisible(returnTarget)
        void handleSetChannelMuted(channelId, muted)
      },
      copyMessageLink: () => {
        if (!focused) return
        void handleCopyMessageLink(focused.channelId, focused.message, returnTarget instanceof HTMLElement ? returnTarget : null)
      },
      quoteMessage: () => {
        handleQuoteFromPalette(focused)
      },
    })
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    // A modal dialog is the topmost layer and handles its own Escape / Tab (docs/ui.md §9).
    if (typeof document !== 'undefined' && document.querySelector('dialog:modal')) {
      return
    }
    if (profilePopover && shouldCloseOnEscape(e)) {
      e.preventDefault()
      profilePopoverRef?.closeWithFocusReturn()
      return
    }
    if (
      dispatchWorkspaceShortcut(
        e,
        {
          platform: keymapPlatform,
          getColumnNav: getColumnNavContext,
          canTogglePanel,
          getLayerState: () => ({
            drawerOpen,
            panelOpen: panelOpen && !(isPhone && searchOpen),
            searchOpen,
            messageRowFocused: Boolean(
              typeof document !== 'undefined' && document.activeElement?.closest('.ui-message-row'),
            ),
            canFocusComposer: Boolean(mainComposerRef),
          }),
        },
        commandActions,
      )
    ) {
      e.preventDefault()
    }
  }

  // Best-effort prompt for any Channel's unsent draft or pending send in the session (docs/ui.md §3).
  function handleBeforeUnload(e: BeforeUnloadEvent) {
    if (session.sync.hasUnsavedChanges()) {
      e.preventDefault()
    }
  }
</script>

<svelte:window
  onkeydown={handleWindowKeydown}
  onbeforeunload={handleBeforeUnload}
/>

<div
  class="workspace"
  data-panel-open={panelOpen}
  data-drawer-open={drawerOpen}
  data-mobile-level={effectiveMobileLevel}
>
  <nav class="rail" aria-label="メインナビゲーション">
    <div class="rail__top">
      <div class="rail__logo" aria-hidden="true">
        <Logo />
      </div>
      <Button
        variant="icon"
        ariaLabel="チャンネル一覧"
        ariaExpanded={drawerOpen}
        onclick={() => {
          if (isPhone) {
            drawerOpen = false
            nav.navigate({ type: 'list' })
          } else {
            drawerOpen = !drawerOpen
          }
        }}
      >
        #
      </Button>
      <Button
        bind:buttonRef={paletteBtnRef}
        variant="icon"
        ariaLabel={formatAriaLabelWithShortcut('コマンドパレットを開く', 'open-palette', keymapPlatform)}
        onclick={() => openPalette(paletteBtnRef)}
      >
        ⌕
      </Button>
      {#if session.savedMessages}
        <Button
          variant="icon"
          ariaLabel="保存済み"
          ariaCurrent={savedOpen ? 'page' : undefined}
          disabled={organizationUnavailable || !currentOrganizationId}
          onclick={handleOpenSaved}
        >
          ★
        </Button>
      {/if}
    </div>

    <div class="rail__bottom">
      {#if onsettings}
        <Button bind:buttonRef={settingsButtonRef} variant="icon" ariaLabel="設定" onclick={onsettings}>⚙</Button>
      {/if}
      {#if onsignout}
        <Button variant="icon" ariaLabel="ログアウト" disabled={busy} onclick={onsignout}>⇥</Button>
      {/if}
    </div>
  </nav>

  <nav id="channel-content" class="channel-column" aria-labelledby="channel-list-heading" tabindex="-1">
    <WorkspaceChannelColumn
      {organizations}
      {currentOrganizationId}
      {organization}
      {organizationUnavailable}
      showMobileSearch={isPhone && effectiveMobileLevel === 'channels' && Boolean(workspaceSearch.model && searchState)}
      searchInput={searchState?.input ?? ''}
      {searchOpen}
      searchDisabled={organizationUnavailable || !currentOrganizationId}
      searchScopeState={searchState}
      channelListStatus={s.status}
      channelListTimedOut={announcementView.channelListTimedOut}
      sectionsReconnecting={Boolean(sectionsState?.reconnecting)}
      channels={s.channels}
      selectedId={s.selectedId}
      activeTopicId={route?.channelId === s.selectedId ? (route?.topicId ?? null) : null}
      topics={currentTopicsState && selected?.id === s.selectedId ? currentTopicsState.topics : []}
      allTopicsKnown={selected?.id === s.selectedId ? allTopicsKnown : false}
      {channelUnreadCount}
      {channelMentionUnreadCount}
      topicUnreadCounts={selectedChannelUnreadState?.topics ?? {}}
      sections={session.sections}
      bind:collapsedSections
      {creationAccess}
      createChannelDraft={channelCreation}
      archivedList={s.archivedList}
      dms={dmState && session.dms
        ? {
            rows: dmState.rows,
            loading: dmState.status === 'loading',
            error: dmState.status === 'error',
            message: dmState.message,
            busy: dmState.busy,
            more: !dmState.lanes.browse.done,
          }
        : null}
      {members}
      {authError}
      bind:headingRef={channelListHeadingRef}
      bind:searchInputRef={channelListSearchInputRef}
      {onselectorganization}
      onsearchinput={(value) => workspaceSearch.setInput(value)}
      onsearchscopechange={workspaceSearch.selectScope}
      onsearchsubmit={(value) => handleSubmitSearch(value, 'channel-list')}
      onretrychannels={() => {
        announcements.resetChannelListTimeout()
        void channels.load()
      }}
      onselectchannel={handleSelectChannel}
      onselecttopic={handleSelectTopic}
      onopenalltopics={(opener) => nav.navigate({ type: 'tab', tab: 'topics' }, opener)}
      oncreatechannel={handleCreateChannel}
      onholdarchived={() => channels.holdArchived()}
      onretryarchived={() => channels.retryArchived()}
      ondmmore={() => session.dms?.browse()}
      ondmretry={() => session.dms?.refresh()}
      onopenmembers={() => { void members?.load() }}
      onopendm={session.dms ? (member) => { void handleOpenDm(member) } : undefined}
      onmemberchanged={(id) => {
        if (organization && id === organization.member.id && currentOrganizationId) {
          onselectorganization?.(currentOrganizationId)
        }
      }}
    />
  </nav>

  <main id="main-content" class="main-card" tabindex="-1">
    <WorkspaceMainView
      searchState={workspaceSearch.model ? searchState : undefined}
      {searchOpen}
      searchDisabled={organizationUnavailable || !currentOrganizationId}
      {selected}
      {awaitingDmIdentity}
      {conversationName}
      {currentChannel}
      {currentLive}
      currentTimelineUnavailable={currentTimeline?.status === 'unavailable'}
      {currentTopics}
      {currentProjection}
      {currentReplies}
      {currentUnread}
      reactions={session.reactions ?? null}
      messageEdit={session.messageEdit ?? null}
      savedMessages={session.savedMessages ?? null}
      {savedOpen}
      {canDeleteAny}
      {dmSendDisabled}
      activeTopicId={route?.topicId ?? null}
      {resolvedTopicName}
      topicStatus={session.navigationTargets?.state.topic.status ?? 'idle'}
      messageLinkStatus={messageLinkState?.channelId === selected?.id ? messageLinkState?.status : 'idle'}
      {search}
      organizationName={organization?.organization.name}
      selfId={organization?.member.id ?? ''}
      canRenewDm={organization?.member.role !== 'guest'}
      {dmLapsed}
      dmBusy={dmState?.busy ?? false}
      {selectedArchived}
      {archiveStatePending}
      {sendDisabled}
      {reactionAddDisabled}
      {reactionRemoveDisabled}
      {organizationUnavailable}
      reconnecting={announcementView.reconnecting}
      channelListStatus={s.status}
      {panelOpen}
      muteError={panelOpen ? undefined : muteError}
      {mainViewSelected}
      {awaitingInitialSenders}
      members={members?.state.members ?? []}
      resolveSenderName={resolveSender}
      resolveSearchContext={workspaceSearch.resolveContext}
      resolveSavedContext={resolveSavedContext}
      {resolveMentionName}
      bind:searchInputRef={searchInputRef}
      bind:searchResultsHeadingRef={searchResultsHeadingRef}
      bind:savedHeadingRef={savedHeadingRef}
      bind:mainHeadingRef={mainHeadingRef}
      bind:panelToggleBtn={panelToggleBtn}
      bind:composerRef={mainComposerRef}
      bind:topicInputRef={mainTopicInputRef}
      bind:timelineRef={mainTimelineRef}
      onsearchinput={(value) => workspaceSearch.setInput(value)}
      onsearchscopechange={workspaceSearch.selectScope}
      onsearchsubmit={(value) => handleSubmitSearch(value, 'main')}
      onclosesearch={handleCloseSearch}
      onopensearchresult={(target) => workspaceSearch.openSearchResult(target)}
      onopensaveditem={handleOpenSavedItem}
      onloadmoresearch={() => workspaceSearch.loadMore()}
      onretrysearch={() => workspaceSearch.retry()}
      onbacktochannels={() => {
        if (isPhone) nav.navigate({ type: 'list' })
      }}
      onbacktochannel={() => nav.navigate({ type: 'topic-back' })}
      ontogglepanel={togglePanel}
      onrenewdm={() => { if (selected?.kind === 'dm') void handleOpenDm(selected.peer.id, true) }}
      onmentionrequest={() => { void members?.load() }}
      onopentopic={handleSelectTopic}
      onopenreplies={handleOpenReplies}
      {formatQuote}
      oncopylink={handleCopyMessageLink}
      onnavigate={handleNavigateInApp}
      onopenprofile={(channelId, message, memberId, fallbackName, opener) =>
        handleOpenProfile('main', channelId, message, memberId, fallbackName, opener)}
      onopenreactors={session.reactorList ? handleOpenReactors : undefined}
      onopenreactionpicker={session.reactions?.writesEnabled ? handleOpenReactionPicker : undefined}
      onrequestdelete={session.messageDelete?.writesEnabled ? handleRequestDelete : undefined}
      onretrytopicmeta={() => {
        if (route) void session.navigationTargets?.load(route, true)
      }}
      onretrymessagelink={() => {
        session.messageLink?.retry()
      }}
      ongoToChannelList={goToChannelList}
      onrecheckmembership={onselectorganization && currentOrganizationId ? () => onselectorganization(currentOrganizationId) : undefined}
      onswitchorganization={otherOrg && onselectorganization ? () => onselectorganization(otherOrg.organization_id) : undefined}
      onpositioningchange={(positioning) => {
        reportedPositioning = { key: initialDisplayViewKey, positioning }
      }}
      onfirstunreadavailablechange={(available) => {
        reportedFirstUnread = { key: initialDisplayViewKey, available }
      }}
      oncomposerdisabledchange={(disabled) => {
        mainComposerDisabled = disabled
      }}
    />
  </main>

  {#if panelOpen}
    <div class="right-panel-slot">
      <Panel
        id="panel-content"
        title={selected ? `${selected.kind === 'dm' ? '' : '# '}${conversationName}` : '詳細'}
        activeTab={activePanelTab}
        mode={route?.panel?.startsWith('reply:') ? 'reply' : 'tabs'}
        showBack={!!nav.state.previousTab || isPhone}
        onback={() => nav.navigate({ type: selected?.kind !== 'dm' && nav.state.previousTab ? 'reply-back' : 'close' })}
        bind:headingRef={panelHeadingRef}
        onselecttab={(tab) => {
          nav.navigate({ type: 'tab', tab })
        }}
        onclose={closePanel}
      >
        {#if isPhone && searchState && !organizationUnavailable}
          <div class="panel-search">
            <SearchBar
              value={searchState.input}
              scopeState={searchState}
              disabled={!currentOrganizationId}
              bind:inputRef={panelSearchInputRef}
              oninput={workspaceSearch.setInput}
              onscopechange={workspaceSearch.selectScope}
              onsubmit={(value) => handleSubmitSearch(value, 'panel')}
            />
          </div>
        {/if}
        <WorkspacePanelContent
          mode={route?.panel?.startsWith('reply:') ? 'reply' : 'tabs'}
          activeTab={activePanelTab}
          organizationId={currentOrganizationId ?? undefined}
          {selected}
          {currentChannel}
          {currentTopics}
          {currentReplies}
          {currentUnread}
          reactions={session.reactions ?? null}
          messageEdit={session.messageEdit ?? null}
          savedMessages={session.savedMessages ?? null}
          {canDeleteAny}
          {dmSendDisabled}
          {channelMemberModel}
          moveChain={session.moveChain}
          activeTopicId={route?.topicId ?? null}
          {activeReplyMessageId}
          {resolvedReplyAnchor}
          replyTargetStatus={replyTargetState.status}
          {searchReply}
          {searchLinkReply}
          searchVisit={searchReply ? searchRoute?.visit : undefined}
          searchRoute={searchReply ? searchRoute : undefined}
          selfId={organization?.member.id}
          {organizationUnavailable}
          currentTimelineUnavailable={currentTimeline?.status === 'unavailable'}
          {sendDisabled}
          {reactionAddDisabled}
          {reactionRemoveDisabled}
          {selectedArchived}
          {archiveStatePending}
          {muteError}
          mute={channelMute && { muted: channelMute.muted, disabled: muteDisabled }}
          onsetmute={channelMute ? (muted) => {
            if (channelMute) void handleSetChannelMuted(channelMute.channelId, muted)
          } : undefined}
          members={members?.state.members ?? []}
          resolveSenderName={resolveSender}
          {resolveMentionName}
          bind:replyComposerRef={replyComposerRef}
          bind:replyPanelRef={replyPanelRef}
          {onannounce}
          onmentionrequest={() => { void members?.load() }}
          onopenreplies={handleOpenReplies}
          {formatQuote}
          oncopylink={handleCopyMessageLink}
          onnavigate={handleNavigateInApp}
          onopenprofile={(channelId, message, memberId, fallbackName, opener) =>
            handleOpenProfile('reply', channelId, message, memberId, fallbackName, opener)}
          onopenreactors={session.reactorList ? handleOpenReactors : undefined}
          onopenreactionpicker={session.reactions?.writesEnabled ? handleOpenReactionPicker : undefined}
          onrequestdelete={session.messageDelete?.writesEnabled ? handleRequestDelete : undefined}
          onretrytarget={() => {
            if (searchReply) void session.searchAnchor?.retry()
            else if (route) void session.navigationTargets?.load(route, true)
          }}
          onretryreplyload={() => {
            if (route) void session.navigationTargets?.load(route, true)
          }}
          ongoToChannelList={goToChannelList}
          onrecheckmembership={onselectorganization && currentOrganizationId ? () => { if (currentOrganizationId) onselectorganization(currentOrganizationId) } : undefined}
          onswitchorganization={otherOrg && onselectorganization ? () => { if (otherOrg) onselectorganization(otherOrg.organization_id) } : undefined}
          onselecttopic={handleSelectTopic}
          onstartnewtopic={handleStartNewTopic}
          onrename={(name) => (selected?.kind === 'channel' ? channels.rename(selected.id, name) : Promise.resolve(null))}
          onarchive={() => (selected?.kind === 'channel' ? channels.archive(selected.id) : Promise.resolve(null))}
          onrestore={() => (selected?.kind === 'channel' ? channels.restore(selected.id) : Promise.resolve(null))}
          oncomposerdisabledchange={(disabled) => {
            replyComposerDisabled = disabled
          }}
        />
      </Panel>
    </div>
  {/if}

  <CommandPalette
    open={paletteOpen}
    items={paletteItems}
    platform={keymapPlatform}
    returnFocusTarget={paletteReturnFocusTarget}
    returnFocusFallback={mainComposerRef}
    onselect={runPaletteCommand}
    onclose={closePalette}
  />
  <ShortcutListDialog
    open={shortcutListOpen}
    platform={keymapPlatform}
    messageWritesEnabled={Boolean(session.messageEdit?.writesEnabled || session.messageDelete?.writesEnabled)}
    returnFocusFallback={mainComposerRef}
    onclose={() => { shortcutListOpen = false }}
  />
  <CopyLinkDialog
    open={copyLinkDialog !== null}
    url={copyLinkDialog?.url ?? ''}
    returnFocusFallback={copyLinkDialog?.opener ?? mainComposerRef}
    onclose={() => { session.messageLink?.dismissCopyDialog() }}
  />
  <MemberProfilePopover
    bind:this={profilePopoverRef}
    open={profilePopover !== null && profilePopoverData !== null}
    displayName={profilePopoverData?.displayName ?? ''}
    roleLabel={profilePopoverData?.roleLabel ?? null}
    canOpenDm={profilePopoverData?.canOpenDm ?? false}
    canMention={profilePopoverData?.canMention ?? false}
    dmBusy={dmState?.busy ?? false}
    dmError={profilePopoverDmError}
    anchorEl={profilePopover?.anchorEl ?? null}
    openerEl={profilePopover?.openerEl ?? null}
    returnFocusFallback={profilePopover?.surface === 'reply' ? (replyComposerRef ?? mainComposerRef) : mainComposerRef}
    onopendm={() => { void handleProfileOpenDm() }}
    onmention={handleProfileMention}
    onclose={closeProfilePopover}
  />
  {#if session.reactorList && reactorListState}
    <ReactorListDialog
      open={reactorListState.open}
      emoji={reactorListState.emoji}
      members={reactorListState.members}
      hasMore={reactorListState.nextCursor !== null}
      loading={reactorListState.loading}
      error={reactorListState.error}
      retryable={reactorListState.retryable}
      returnFocusFallback={mainComposerRef}
      onloadmore={() => { void session.reactorList?.loadMore() }}
      onretry={() => { void session.reactorList?.retry() }}
      onclose={() => { session.reactorList?.close() }}
    />
  {/if}
  {#if session.reactions?.writesEnabled}
    <ReactionPickerDialog
      open={reactionPickerTarget !== null && resolvedPickerMessage !== null && !resolvedPickerMessage.deleted && !reactionAddDisabled}
      currentReactions={reactionPickerTarget && resolvedPickerMessage
        ? session.reactions.displayReactions(reactionPickerTarget.channelId, resolvedPickerMessage)
        : []}
      returnFocusFallback={mainComposerRef}
      onselect={(emoji) => {
        const target = reactionPickerTarget
        const current = target ? resolveWorkspaceMessage(target.channelId, target.messageId) : null
        if (target && current && !current.deleted && !reactionAddDisabled) {
          session.reactions?.toggle(target.channelId, current, emoji)
        }
      }}
      onclose={() => { reactionPickerTarget = null }}
    />
  {/if}
  {#if session.messageDelete?.writesEnabled}
    <DeleteMessageDialog
      open={Boolean(deleteDialogState)}
      busy={deleteDialogState?.busy ?? false}
      senderName={deleteDialogState?.senderName ?? ''}
      body={deleteDialogState?.body ?? ''}
      error={deleteDialogState?.error ?? null}
      versionConflict={deleteDialogState?.versionConflict ?? false}
      conflictUnresolved={deleteDialogState?.conflictUnresolved ?? false}
      alreadyDeleted={deleteDialogState?.alreadyDeleted ?? false}
      archived={Boolean(deleteDialogState?.archived) || selectedArchived}
      archiveStatePending={deleteDialogState?.archiveStatePending ?? false}
      returnFocusFallback={mainComposerRef}
      onconfirm={() => void handleConfirmDelete().catch(console.error)}
      oncancel={handleCancelDelete}
    />
  {/if}
  {#if session.messageEdit?.writesEnabled}
    <Dialog
      open={Boolean(pendingEditSwitch)}
      title="編集中の内容を破棄しますか？"
      description="別のメッセージの編集を始めると、現在入力中の編集内容は失われます。"
      cancelLabel="キャンセル"
      confirmLabel="破棄して切り替え"
      returnFocusFallback={mainComposerRef}
      onconfirm={() => { session.messageEdit?.confirmSwitch() }}
      oncancel={() => { session.messageEdit?.cancelSwitch() }}
    />
  {/if}
</div>

<style>
  .workspace {
    position: relative;
    display: grid;
    grid-template-columns: var(--rail-width) var(--channel-col-width) minmax(var(--main-min-width), 1fr);
    gap: var(--region-gap);
    height: 100%;
    padding: var(--space-8);
    background-color: var(--app);
    min-width: 0;
    /* clip (not hidden) avoids creating a scroll container that focus() on a sliding-in panel can scroll sideways */
    overflow: clip;
  }

  .workspace[data-panel-open='true'] {
    grid-template-columns:
      var(--rail-width)
      var(--channel-col-width)
      minmax(var(--main-min-width), 1fr)
      var(--panel-width);
  }

  .rail {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-8) var(--space-4);
    border-radius: var(--radius-16);
    background-color: var(--navbox);
    min-width: 0;
    min-height: 0;
  }

  .rail__top,
  .rail__bottom {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-8);
  }

  .rail__logo {
    display: grid;
    place-items: center;
    width: var(--touch-target);
    height: var(--touch-target);
  }

  .channel-column {
    display: grid;
    grid-template-rows: auto 1fr auto;
    gap: var(--space-8);
    padding: var(--space-12);
    background-color: var(--navbox);
    border-radius: var(--radius-16);
    height: 100%;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }

  .main-card {
    display: grid;
    grid-template-rows: auto 1fr;
    height: 100%;
    min-height: 0;
    min-width: 0;
    background-color: var(--surface);
    border-radius: var(--radius-16);
    overflow: hidden;
  }

  .right-panel-slot {
    height: 100%;
    min-height: 0;
    min-width: 0;
  }

  /* 960px - 1279px: right panel overlays main from the right (docs/ui.md §3) */
  @media (960px <= width < 1280px) {
    .workspace,
    .workspace[data-panel-open='true'] {
      grid-template-columns: var(--rail-width) var(--channel-col-width) minmax(var(--main-min-width), 1fr);
    }

    .right-panel-slot {
      position: absolute;
      top: var(--space-8);
      right: var(--space-8);
      bottom: var(--space-8);
      width: var(--panel-width);
      z-index: 20;
    }
  }

  /* 600px - 959px: channel column is a drawer; right panel overlays min(420px, 100%) (docs/ui.md §3) */
  @media (600px <= width < 960px) {
    .workspace,
    .workspace[data-panel-open='true'] {
      grid-template-columns: var(--rail-width) minmax(0, 1fr);
    }

    .channel-column {
      display: none;
    }

    .workspace[data-drawer-open='true'] .channel-column {
      display: grid;
      position: absolute;
      top: var(--space-8);
      left: calc(var(--rail-width) + var(--space-16));
      bottom: var(--space-8);
      width: var(--channel-col-width);
      z-index: 30;
    }

    .right-panel-slot {
      position: absolute;
      top: var(--space-8);
      right: var(--space-8);
      bottom: var(--space-8);
      width: min(var(--panel-narrow-max), calc(100% - var(--space-16)));
      z-index: 20;
    }
  }

  /* < 600px (phone): one screen at a time, bottom tab bar only at channels level (docs/ui.md §3) */
  @media (width < 600px) {
    .panel-search {
      margin-bottom: var(--space-8);
    }

    .workspace,
    .workspace[data-panel-open='true'] {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: 1fr auto;
      padding: var(--space-4);
      gap: var(--space-4);
    }

    .rail {
      grid-row: 2;
      flex-direction: row;
      width: 100%;
      padding: var(--space-4) var(--space-12);
    }

    .rail__top,
    .rail__bottom {
      flex-direction: row;
    }

    .workspace[data-mobile-level='view'] .rail,
    .workspace[data-mobile-level='view'] .channel-column,
    .workspace[data-mobile-level='view'] .right-panel-slot {
      display: none;
    }

    .workspace[data-mobile-level='channels'] .main-card,
    .workspace[data-mobile-level='channels'] .right-panel-slot {
      display: none;
    }

    .workspace[data-mobile-level='panel'] .rail,
    .workspace[data-mobile-level='panel'] .channel-column,
    .workspace[data-mobile-level='panel'] .main-card {
      display: none;
    }
  }
</style>
