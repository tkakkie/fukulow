<script lang="ts">
  import type { Member } from './api'
  import type { MentionName } from './mentions'
  import type { NavigationTarget } from './navigation-url'
  import { tick, untrack } from 'svelte'
  import { createSubscriber } from 'svelte/reactivity'
  import type { Message, ReactionEmoji } from './api'
  import type { MessageEditAdapter } from './message-edit.svelte'
  import { canDeleteMessage, canEditMessage } from './message-permissions'
  import { applyMentionToComposer } from './member-profile-composer'
  import { applyQuoteToComposer } from './message-quote-composer'
  import type { ReactionsAdapter } from './reactions.svelte'
  import type { SavedMessagesAdapter } from './saved-messages.svelte'
  import { resolvePostDeleteFocusId } from './reply-anchor'
  import { resolveRovingMessageId } from './composer-keys'
  import Composer from './Composer.svelte'
  import VirtualRows from './ui/VirtualRows.svelte'
  import { focusTarget } from './focus-management'
  import { type RepliesAdapter } from './replies.svelte'
  import type { ChannelSync } from './sync.svelte'
  import { createTimelineDraftController } from './timeline-draft'
  import {
    createTimelineScrollController,
    handleTimelineContainerScroll,
    isTimelineDisplayed,
    type ScrollAction,
    type ScrollAnchor,
  } from './timeline-scroll'
  import { isDocumentVisible } from './timeline-presentation'
  import { viewportAdapter } from './viewport.svelte'
  import { timelineSendAdapter } from './timeline-send.svelte'
  import type { ViewportTicket } from './viewport-controller'
  import { createTimelineViewController, type TimelineRowWindow } from './timeline-view'
  import { resolveFirstUnreadTarget, type FirstUnreadAnchor } from './first-unread-jump'
  import { firstUnreadJumpAdapter } from './first-unread-jump.svelte'
  import { linePosition, type MainTimelineLine } from './topic-selectors'
  import type { TopicsAdapter } from './topics.svelte'
  import type { SearchPresentation } from './search-anchor.svelte'
  import type { UnreadAdapter } from './unread.svelte'
  import TimelineFrame from './TimelineFrame.svelte'
  import SearchAnchorStatus from './ui/SearchAnchorStatus.svelte'
  import Button from './ui/Button.svelte'
  import EmptyState from './ui/EmptyState.svelte'
  import MessageEditForm from './ui/MessageEditForm.svelte'
  import MessageRow from './ui/MessageRow.svelte'
  import ReadMarker from './ui/ReadMarker.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import TopicSummaryLine from './ui/TopicSummaryLine.svelte'

  // The session owns the sync controller and outlives this component; this only displays its state.
  let {
    channel,
    topics = null,
    projection = null,
    replies = null,
    unread = null,
    reactions = null,
    messageEdit = null,
    savedMessages = null,
    canDeleteAny = false,
    dmSendDisabled = false,
    channelId = '',
    selfId = '',
    viewSelected = true,
    awaitingInitialSenders = false,
    organizationUnavailable = false,
    reconnecting = false,
    archived = false,
    sendDisabled = false,
    reactionAddDisabled,
    reactionRemoveDisabled = false,
    resolveSenderName,
    resolveMentionName,
    members = [],
    onmentionrequest,
    composerRef = $bindable(null),
    topicInputRef = $bindable(null),
    onopentopic,
    onopenreplies,
    formatQuote,
    oncopylink,
    onnavigate,
    onopenprofile,
    onopenreactors,
    onopenreactionpicker,
    onrequestdelete,
    search,
    ongoToChannelList,
    onrecheckmembership,
    onswitchorganization,
    onpositioningchange,
    oncomposerdisabledchange,
    onfirstunreadavailablechange,
  }: {
    channel: ChannelSync
    topics?: TopicsAdapter | null
    projection?: TopicsAdapter | null
    replies?: RepliesAdapter | null
    unread?: UnreadAdapter | null
    reactions?: ReactionsAdapter | null
    messageEdit?: MessageEditAdapter | null
    savedMessages?: SavedMessagesAdapter | null
    canDeleteAny?: boolean
    dmSendDisabled?: boolean
    channelId?: string
    selfId?: string
    viewSelected?: boolean
    awaitingInitialSenders?: boolean
    organizationUnavailable?: boolean
    reconnecting?: boolean
    archived?: boolean
    sendDisabled?: boolean
    reactionAddDisabled?: boolean
    reactionRemoveDisabled?: boolean
    resolveSenderName?: (senderId: string) => string
    resolveMentionName?: MentionName
    members?: readonly Member[]
    onmentionrequest?: () => void
    composerRef?: HTMLInputElement | HTMLTextAreaElement | null
    topicInputRef?: HTMLInputElement | HTMLTextAreaElement | null
    onopentopic?: (topicId: string) => void
    onopenreplies?: (message: Message, opener?: HTMLElement | null) => void
    formatQuote?: (channelId: string, message: Message) => string | null
    oncopylink?: (channelId: string, message: Message, opener?: HTMLElement | null) => void
    onnavigate?: (target: NavigationTarget) => void
    onopenprofile?: (channelId: string, message: Message, memberId: string, fallbackName: string | undefined, opener: HTMLElement | null) => void
    onopenreactors?: (channelId: string, message: Message, emoji: ReactionEmoji, opener?: HTMLElement | null) => void
    onopenreactionpicker?: (channelId: string, message: Message, opener?: HTMLElement | null) => void
    onrequestdelete?: (channelId: string, message: Message, senderName: string, afterDelete: () => void, opener?: HTMLElement | null) => void
    search?: SearchPresentation
    ongoToChannelList?: () => void
    onrecheckmembership?: () => void
    onswitchorganization?: () => void
    onpositioningchange?: (positioning: boolean) => void
    oncomposerdisabledchange?: (disabled: boolean) => void
    onfirstunreadavailablechange?: (available: boolean) => void
  } = $props()

  const currentChannelId = $derived(channelId)
  const editState = $derived(messageEdit?.writesEnabled ? messageEdit.state : null)
  const editSaveBlocked = $derived(archived || Boolean(editState &&
    (editState.archived || editState.archiveStatePending || editState.conflictUnresolved || editState.generationReset)))
  const s = $derived(channel.timeline)
  const cState = $derived(channel.composer)
  const tState = $derived(topics ? topics.state : null)
  const pState = $derived((projection ?? topics)?.state ?? null)
  const rState = $derived(replies ? replies.state : null)
  const searchId = $derived(search?.target.messageId)
  const isLinkSearch = $derived(search?.target.source === 'link')
  const searchVisit = $derived(search?.route?.visit ?? search?.view?.visit)
  const uState = $derived(unread ? unread.state : null)
  const targetUnavailable = $derived(
    s.status === 'unavailable' || Boolean(tState?.unavailable) || Boolean(pState?.unavailable) || organizationUnavailable,
  )
  const lines = $derived.by((): MainTimelineLine[] => {
    if (!search) return pState?.lines ?? s.messages.map(message => ({ kind: 'message', message }))
    return search.view?.lines ?? []
  })
  let skipUnreadVisit = $state(false)
  // The visit stops waiting for its entry position (loading timeout or own send) and opens at the bottom, as after a failed boundary.
  let entryPositionAbandoned = $state(false)
  let scrolledFirstUnreadId = $state<string | null>(null)
  let scrolledFirstUnreadSeq = $state<number | null>(null)
  let scrolledFirstUnreadBoundary = $state<number | null>(null)
  const entry = $derived(uState?.entry?.scope.topicId === null ? uState.entry : null)
  const uGeneration = $derived(uState?.generation ?? null)
  const entryId = $derived(entry?.id ?? null)
  const hasFirstUnreadInView = $derived(
    Boolean(
      entry?.firstUnread &&
        lines.some((l) => l.kind === 'message' && l.message.id === entry.firstUnread!.id),
    ),
  )
  // Once positioned, keep the marker if a newer window evicts its row during list recovery.
  const hasUnreadAtEntry = $derived(Boolean(entry && (entry.unreadAtEntry === null
    ? scrolledFirstUnreadId !== null || hasFirstUnreadInView ||
      (uState?.main.unreadCount != null && (entry.firstUnread || entry.needsOlder))
    : entry.unreadAtEntry > 0)))
  // A seeded entry can have a boundary without a count. Wait before paging only when
  // the first page cannot resolve that boundary on its own.
  const awaitingInitialUnreadCount = $derived(
    Boolean(topics && !archived && entry?.unreadAtEntry === null && entry.needsOlder && uState?.main.unreadCount == null),
  )
  const needsOlderUnreadPage = $derived(
    Boolean(
      entry &&
        scrolledFirstUnreadId === null &&
        hasUnreadAtEntry &&
        (entry.needsOlder || (entry.firstUnread !== null && !hasFirstUnreadInView && scrolledFirstUnreadId !== entry.firstUnread.id)),
    ),
  )
  const awaitingEntryBoundary = $derived(
    Boolean(
      unread &&
        !targetUnavailable &&
        !uState?.stopped &&
        !uState?.error &&
        !uState?.main.stopped &&
        !uState?.main.error &&
        (entry === null || entry.boundary === null),
    ),
  )
  const hasVisitMarker = $derived(
    scrolledFirstUnreadId !== null && scrolledFirstUnreadBoundary !== null,
  )
  const firstUnreadMessageId = $derived(
    !search && !skipUnreadVisit && !entryPositionAbandoned && entry &&
      (hasVisitMarker ||
        (entry.boundary !== null &&
          hasUnreadAtEntry &&
          !needsOlderUnreadPage &&
          entry.firstUnread !== null))
      ? (scrolledFirstUnreadId ?? entry.firstUnread?.id ?? null)
      : null,
  )
  const replyCounts = $derived(replies?.counts ?? {})
  const mainPending = $derived(s.pending.filter((p) => !p.replyTo && !p.topicId))
  const effectiveStatus = $derived<'loading' | 'ready' | 'unavailable' | 'error'>(
    targetUnavailable
      ? 'unavailable'
      : search ? (!search.view || search.view.status === 'loading' ? 'loading' : 'ready')
      : s.status === 'error' || Boolean(tState && s.status === 'ready' && tState.main.asOfSeq === undefined && tState.main.error)
        ? 'error'
        : s.status === 'loading' || Boolean(pState?.awaitingConfirmation) || Boolean(tState && s.status === 'ready' && tState.main.asOfSeq === undefined && tState.main.loading) || awaitingInitialSenders
          ? 'loading'
          : 'ready',
  )
  const hasOlder = $derived(search ? search.view?.hasOlder : tState ? tState.main.asOfSeq !== undefined && tState.main.hasMore : s.hasOlder)
  const loadingOlder = $derived(search ? search.view?.paging : tState ? tState.main.asOfSeq !== undefined && tState.main.loading : s.loadingOlder)
  const olderError = $derived(search ? search.view?.pageError === 'older' : tState ? tState.main.asOfSeq !== undefined && tState.main.error : s.olderError)

  const scrollController = createTimelineScrollController()
  const pin = viewportAdapter({
    onGeometry(element) {
      untrack(() => {
        handleTimelineContainerScroll(element, scrollController, viewport.pinned)
        reportPresented()
        firstUnreadJump.refresh()
      })
    },
  })
  const viewport = pin.controller
  const subscribeScroll = createSubscriber((update) => scrollController.subscribe(update))
  const scrollView = $derived.by(() => {
    subscribeScroll()
    return scrollController.get()
  })

  let rowWindow = $state<TimelineRowWindow | null>(null)
  let scrollEl = $state<HTMLElement | null>(null)
  let confirmReplaceId = $state<string | null>(null)
  let activeRowId = $state<string | null>(null)
  // Until the first history page arrives, `hasOlder` cannot tell whether the first Unread is still to load.
  const mainHistoryPending = $derived(Boolean(tState && tState.main.asOfSeq === undefined && !tState.main.error))
  const awaitingEntryPosition = $derived(
    !search && !skipUnreadVisit && !entryPositionAbandoned &&
      (awaitingEntryBoundary ||
        Boolean((awaitingInitialUnreadCount || needsOlderUnreadPage) && (hasOlder || mainHistoryPending) && !olderError)),
  )
  let initialScrollApplied = $state(false)
  const loadFailed = $derived(effectiveStatus === 'error' || (effectiveStatus === 'loading' && scrollView.loadingTimedOut))
  const canPosition = $derived(!targetUnavailable && !loadFailed)
  // Keep rows mounted for positioning. Error and unavailable states show the loaded rows (§5, §8).
  const positioning = $derived(canPosition && !initialScrollApplied && (awaitingEntryPosition || firstUnreadMessageId !== null))

  export function isPositioning(): boolean {
    return positioning
  }

  let pendingScrollAction: { action: ScrollAction; anchor: ScrollAnchor | null; ticket: ViewportTicket } | null = null
  let lastScrollScopeKey = ''
  let lastScrollEntryId: symbol | null = null
  const mainStopped = $derived(Boolean(uState?.stopped || uState?.main.stopped))
  const focusableMessageIds = $derived(
    lines.flatMap((l) => (l.kind === 'message' ? [l.message.id] : [])),
  )
  const confirmedMessageRows = $derived(
    lines.flatMap((l) => (l.kind === 'message' ? [l.message] : [])),
  )
  const allRowIds = $derived(
    lines.map((l) => (l.kind === 'message' ? l.message.id : `topic:${l.topicId}`)),
  )
  const visitBoundary = $derived(scrolledFirstUnreadBoundary ?? entry?.boundary ?? null)
  const firstUnreadAnchor = $derived<FirstUnreadAnchor | null>(
    firstUnreadMessageId !== null && entry && visitBoundary !== null
      ? {
          id: firstUnreadMessageId,
          createdSeq: scrolledFirstUnreadSeq ?? entry.firstUnread?.created_seq ?? null,
          boundary: visitBoundary,
        }
      : null,
  )
  const retainedFloor = $derived(
    search ? null : tState ? (tState.main.before ?? null) : (s.oldestSeq ?? null),
  )
  const firstUnreadJumpActive = $derived(
    Boolean(
      !search &&
        !targetUnavailable &&
        initialScrollApplied &&
        !positioning &&
        firstUnreadAnchor !== null &&
        viewSelected &&
        !awaitingInitialSenders,
    ),
  )
  const resolvedFirstUnreadTarget = $derived(
    resolveFirstUnreadTarget({
      active: firstUnreadJumpActive,
      anchor: firstUnreadAnchor,
      rows: confirmedMessageRows,
      hasOlder: Boolean(hasOlder),
      retainedFloor,
    }),
  )
  const displayFirstUnreadId = $derived(
    positioning
      ? firstUnreadMessageId
      : resolvedFirstUnreadTarget.status === 'retained'
        ? resolvedFirstUnreadTarget.messageId
        : null,
  )
  let mountedIds = $state<string[]>([])
  const rovingRowId = $derived(resolveRovingMessageId(focusableMessageIds.filter(id => mountedIds.includes(id)), activeRowId))

  const viewportTarget = $derived(currentChannelId)
  const viewportDisplayed = $derived(!awaitingInitialSenders && viewSelected)
  const sends = timelineSendAdapter({
    viewport,
    getTarget: () => viewportTarget,
    getChannel: () => channel,
    getSearch: () => search?.route,
    afterUpdate: tick,
    onPlacement: leaveSearch => {
      if (!initialScrollApplied || leaveSearch) entryPositionAbandoned = true
      if (leaveSearch) skipUnreadVisit = true
      initialScrollApplied = true
      pendingScrollAction = null
    },
    hasNewer: () => Boolean(pState?.main.hasNewer),
    loadLatest: isCurrent => (projection ?? topics)?.loadMainLatest(isCurrent),
    getVisit: () => searchVisit,
    bindPin: pinned => (projection ?? topics)?.bindMainPin(pinned),
    getRows: () => lines.map(line => line.kind === 'message'
      ? { id: line.message.id, message: line.message }
      : { id: `topic:${line.topicId}`, message: line.latestMessage }),
    getPending: () => mainPending,
  })
  const jumpToBottom = sends.latest

  const {
    reportPresented,
    focusMessage,
    handleRowKeydown,
    captureCurrentAnchor,
    applyScrollAction,
    loadOlderWithAnchor,
  } = createTimelineViewController({
    scrollController,
    viewport,
    getScrollEl: () => scrollEl,
    getRowWindow: () => rowWindow,
    getFocusableMessageIds: () => focusableMessageIds,
    setActiveRowId: (id) => {
      activeRowId = id
    },
    afterUpdate: tick,
    isPositioning: () => positioning,
    presentation: {
      isEnabled: () => Boolean(unread),
      isAwaitingInitialSenders: () => awaitingInitialSenders,
      isViewSelected: () => viewSelected,
      isTargetUnavailable: () => targetUnavailable,
      getExpectedTopicId: () => null,
      getEntry: () => uState?.entry ?? null,
      isSearchActive: () => Boolean(search),
      isSearchReady: () => search?.view?.status === 'ready',
      isInitialScrollApplied: () => initialScrollApplied,
      isSkipUnreadVisit: () => skipUnreadVisit,
      needsOlderUnreadPage: () => needsOlderUnreadPage,
      isEntryPositionAbandoned: () => entryPositionAbandoned,
      getFirstUnreadMessageId: () => firstUnreadMessageId,
      getScrolledFirstUnreadId: () => scrolledFirstUnreadId,
      onPresented: (visitId, seqs) => unread?.presented(visitId, seqs),
    },
    search: {
      isActive: () => Boolean(search),
      loadOlder: () => {
        void search?.loadOlder()
      },
    },
    loadOlder: () => {
      if (topics) void topics.loadMain().catch(console.error)
      else void channel.loadOlder().catch(console.error)
    },
  })

  const firstUnreadJump = firstUnreadJumpAdapter({
    viewport,
    getVisitKey: () => entryId,
    getWindowKey: () =>
      topics
        ? `main:${currentChannelId}:${topics.mainWindowGeneration?.() ?? tState?.generation ?? 0}`
        : `channel:${currentChannelId}:${channel.windowGeneration?.() ?? 0}`,
    isActive: () => firstUnreadJumpActive,
    getAnchor: () => firstUnreadAnchor,
    getRows: () => confirmedMessageRows,
    getRetainedFloor: () => retainedFloor,
    getAllRowIds: () => allRowIds,
    getMountedIds: () => mountedIds,
    getScrollEl: () => scrollEl,
    getRowWindow: () => rowWindow,
    hasOlder: () => Boolean(hasOlder),
    isLoadingOlder: () => Boolean(loadingOlder),
    hasOlderError: () => Boolean(olderError),
    captureAnchor: captureCurrentAnchor,
    loadOlder: (loadOptions) => (topics ? topics.loadMain(loadOptions) : channel.loadOlder(loadOptions)),
    setActiveRowId: (id) => {
      activeRowId = id
    },
    afterUpdate: tick,
  })



  function retryInitialLoad() {
    scrollController.resetLoadingTimeout()
    if (topics && s.status === 'ready') void topics.loadMain().catch(console.error)
    else void channel.loadLatest().catch(console.error)
  }

  let requestedMainFor = ''
  let currentVisitId: symbol | undefined
  let enteredTarget = false

  $effect(() => {
    onpositioningchange?.(positioning)
  })

  $effect(() => () => {
    scrollController.destroy()
    firstUnreadJump.destroy()
  })

  $effect(() => {
    void firstUnreadJumpActive
    void firstUnreadAnchor
    void confirmedMessageRows
    void retainedFloor
    void allRowIds
    void mountedIds
    void hasOlder
    void loadingOlder
    void olderError
    void tState?.generation
    void scrollEl
    void entryId
    untrack(() => firstUnreadJump.refresh())
  })

  $effect(() => {
    onfirstunreadavailablechange?.(firstUnreadJump.direction !== null)
  })

  $effect(() => {
    const u = unread
    const id = currentChannelId
    const active = !targetUnavailable
    if (!u || !id || !active) return
    return () => {
      enteredTarget = false
      const vid =
        currentVisitId ??
        untrack(() => (u.state.entry?.scope.topicId === null ? u.state.entry.id : undefined))
      currentVisitId = undefined
      if (vid) u.leave(vid)
    }
  })

  $effect(() => {
    const u = unread
    const id = currentChannelId
    const active = !targetUnavailable
    const generation = uGeneration
    const currentEntryId = entryId
    const stopped = mainStopped
    if (!u || !id || !active || !generation) return
    if (currentEntryId) {
      enteredTarget = true
      currentVisitId = currentEntryId
      return
    }
    if (enteredTarget && stopped) return
    let cancelled = false
    u.visibility(isDocumentVisible())
    const promise = u.enter(null)
    const syncVid = untrack(() =>
      u.state.entry?.scope.topicId === null ? u.state.entry.id : undefined,
    )
    if (syncVid) {
      enteredTarget = true
      currentVisitId = syncVid
    }
    void promise.then((vid) => {
      if (cancelled) return
      if (vid) {
        enteredTarget = true
        currentVisitId = vid
      }
    }).catch(console.error)
    return () => {
      cancelled = true
    }
  })

  $effect(() => {
    const u = unread
    const doc = typeof document !== 'undefined' ? document : null
    if (!u || !doc) return
    const syncVisibility = () => {
      const vis = (doc.visibilityState ?? 'visible') === 'visible'
      u.visibility(vis)
      if (vis) reportPresented()
    }
    syncVisibility()
    doc.addEventListener('visibilitychange', syncVisibility)
    return () => doc.removeEventListener('visibilitychange', syncVisibility)
  })

  $effect(() => {
    if (!topics || !tState || targetUnavailable || s.status !== 'ready') return
    const mainKey = `${currentChannelId}:${tState.generation}`
    // While awaiting confirmation, loading means the Channel is watched and the authorized read can start.
    const canLoadMain = tState.awaitingConfirmation ? tState.main.loading : !tState.main.loading
    if (
      tState.main.asOfSeq === undefined &&
      canLoadMain &&
      !tState.main.error &&
      requestedMainFor !== mainKey
    ) {
      requestedMainFor = mainKey
      void topics.loadMain().catch(console.error)
    }
    for (const topic of tState.topics) {
      if ((topic.baseline === null || topic.latestMessage.created_seq < topic.position) && topic.summaryError === null) {
        void topics.ensureSummary(topic.topicId).catch(console.error)
      }
    }
  })

  $effect(() => {
    // A visit that opened at the bottom no longer positions at the first Unread, so it pages no older history toward it.
    if (search || skipUnreadVisit || entryPositionAbandoned || !needsOlderUnreadPage || !hasOlder || loadingOlder || olderError || targetUnavailable) return
    if (effectiveStatus !== 'ready') return
    loadOlderWithAnchor()
  })

  // Keep scroll state, anchor preservation and 10 s loading timeout synchronized with timeline changes (docs/ui.md §5, §8)
  $effect(() => {
    const id = searchId ? `${currentChannelId}:search` : currentChannelId
    const currentEntryId = searchId ? searchVisit ?? null : entryId
    if (
      id !== lastScrollScopeKey ||
      (currentEntryId !== null && currentEntryId !== lastScrollEntryId)
    ) {
      if (searchId && currentEntryId !== lastScrollEntryId) skipUnreadVisit = false
      lastScrollScopeKey = id
      lastScrollEntryId = currentEntryId
      initialScrollApplied = false
      scrolledFirstUnreadId = null
      scrolledFirstUnreadSeq = null
      scrolledFirstUnreadBoundary = null
      entryPositionAbandoned = false
      pendingScrollAction = null
    }
    const displayed = viewportDisplayed && scrollEl !== null
    const syncMessages = lines.map((line) =>
      line.kind === 'message'
        ? { id: line.message.id, created_seq: line.message.created_seq, sender: line.message.sender }
        : {
            id: `topic:${line.topicId}`,
            created_seq: linePosition(line),
            sender: line.latestMessage.sender,
          },
    )
    const pendingIds = mainPending.map((p) => p.clientMessageId)
    // Positioning counts as loading so the controller's loading timeout bounds it; a hidden view defers positioning
    // to its display (`docs/ui.md` §8), so its wait starts only once displayed.
    const status = positioning && displayed && effectiveStatus === 'ready' ? 'loading' : effectiveStatus
    const targetFirstUnreadId = canPosition ? firstUnreadMessageId : null
    const awaitingFirstUnread = canPosition && awaitingEntryPosition
    const { action, anchor } = scrollController.sync({
      channelId: id,
      visitId: currentEntryId,
      displayed,
      status,
      messages: syncMessages,
      pendingIds,
      selfId,
      viewport: { pinned: viewport.pinned, followsTail: false },
      firstUnreadMessageId: targetFirstUnreadId,
      awaitingFirstUnread,
      searchAnchorId: searchId,
      searchAsOfSeq: search?.view?.asOfSeq,
    })
    if (action !== 'none' && action !== 'preserve_anchor') {
      pendingScrollAction = { action, anchor, ticket: viewport.snapshot() }
    }
    const revealVisit = searchVisit
    void tick().then(async () => {
      if (searchVisit !== revealVisit) return
      if (awaitingInitialSenders || !isTimelineDisplayed(scrollEl, viewSelected)) {
        if (
          !initialScrollApplied &&
          pendingScrollAction &&
          (pendingScrollAction.action === 'scroll_bottom' ||
            pendingScrollAction.action === 'scroll_first_unread' ||
            pendingScrollAction.action === 'scroll_search_anchor')
        ) {
          pendingScrollAction = null
          scrollController.resetInitialScroll()
        }
        return
      }
      if (pendingScrollAction) {
        const deferred = pendingScrollAction
        pendingScrollAction = null
        if (!viewport.isCurrent(deferred.ticket)) return
        if (deferred.action === 'scroll_search_anchor') {
          if (searchId) void rowWindow?.reveal(searchId, isLinkSearch, 'start', deferred.ticket).then(() => {
            if (searchVisit !== revealVisit || !viewport.canWrite(deferred.ticket)) return
            initialScrollApplied = true
            reportPresented()
          }).catch(console.error)
          return
        }
        if (deferred.action === 'scroll_first_unread') {
          await applyScrollAction(deferred.action, deferred.anchor, targetFirstUnreadId, deferred.ticket)
          if (entryId !== currentEntryId) return
          if (!viewport.canWrite(deferred.ticket)) {
            if (!initialScrollApplied) scrollController.resetInitialScroll()
            return
          }
        } else {
          applyScrollAction(deferred.action, deferred.anchor, targetFirstUnreadId, deferred.ticket)
        }
        if (deferred.action === 'scroll_first_unread' && targetFirstUnreadId) {
          scrolledFirstUnreadId = targetFirstUnreadId
          scrolledFirstUnreadSeq =
            entry?.firstUnread?.id === targetFirstUnreadId
              ? entry.firstUnread.created_seq
              : (confirmedMessageRows.find((m) => m.id === targetFirstUnreadId)?.created_seq ?? null)
          scrolledFirstUnreadBoundary = entry?.boundary ?? null
        }
        if (deferred.action === 'scroll_bottom' || deferred.action === 'scroll_first_unread') {
          // Opening at the bottom ends this visit's wait, so a boundary resolving later neither marks nor moves it (`docs/ui.md` §8).
          if (deferred.action === 'scroll_bottom' && !initialScrollApplied && !search) entryPositionAbandoned = true
          initialScrollApplied = true
        }
      } else {
        captureCurrentAnchor()
        if (!search && status === 'ready' && !awaitingFirstUnread && !targetFirstUnreadId) {
          // An empty view opening without its entry position ends the wait, as an opening at the bottom does.
          if (!initialScrollApplied) entryPositionAbandoned = true
          initialScrollApplied = true
        }
      }
      reportPresented()
    }).catch(console.error)
  })

  $effect(() => {
    // An initial history read that times out shows the retryable error instead; `再試行` restarts the same wait.
    if (positioning && scrollView.loadingTimedOut && effectiveStatus === 'ready') entryPositionAbandoned = true
  })

  $effect(() => {
    if (!unread || !viewSelected || targetUnavailable) return
    if (entry?.boundary === null || needsOlderUnreadPage) return
    void tick().then(() => {
      reportPresented()
    }).catch(console.error)
  })


  const {
    handleDiscard,
    handleRestoreRequest,
    handleConfirmReplace,
    handleCancelReplace,
  } = createTimelineDraftController({
    getDraft: () => cState.draft,
    setDraft: (draft) => channel.setDraft(draft),
    getTopicDraft: () => cState.topicDraft,
    setTopicDraft: (topicDraft) => channel.setTopicDraft(topicDraft),
    discard: (id) => channel.discard(id),
    restore: (id) => channel.restore(id),
    canRestore: (id) =>
      !targetUnavailable && mainPending.some((p) => p.clientMessageId === id && p.status === 'failed'),
    getComposerRef: () => composerRef,
    getConfirmReplaceId: () => confirmReplaceId,
    setConfirmReplaceId: (id) => {
      confirmReplaceId = id
    },
    afterUpdate: tick,
  })

  async function handleSubmit(): Promise<boolean> {
    return sends.submit(channel.submitObserved)
  }

  const composerDisabled = $derived(targetUnavailable || sendDisabled)

  $effect(() => {
    oncomposerdisabledchange?.(composerDisabled)
  })

  export function canJumpFirstUnread(): boolean {
    return firstUnreadJump.direction !== null
  }

  export function jumpToFirstUnread(): Promise<boolean> {
    return firstUnreadJump.jump()
  }

  export function quoteMessage(message: Message): boolean {
    if (composerDisabled || !formatQuote || message.deleted) return false
    const startChannelId = currentChannelId
    return applyQuoteToComposer({
      quoteText: formatQuote(startChannelId, message),
      getDraft: () => cState.draft,
      setDraft: (draft) => channel.setDraft(draft),
      getComposer: () => composerRef,
      isCurrent: () => currentChannelId === startChannelId && !composerDisabled,
      afterUpdate: tick,
    })
  }

  export function insertMention(memberId: string): boolean {
    if (composerDisabled || !memberId) return false
    const startChannelId = currentChannelId
    return applyMentionToComposer({
      memberId,
      getDraft: () => cState.draft,
      setDraft: (draft) => channel.setDraft(draft),
      getComposer: () => composerRef,
      isCurrent: () => currentChannelId === startChannelId && !composerDisabled,
      afterUpdate: tick,
    })
  }
</script>

<TimelineFrame
  ariaLabel="タイムライン"
  classes={{
    root: 'timeline-section',
    banner: 'timeline-section__banner',
    positioning: 'timeline-positioning',
    scroll: 'timeline-scroll',
    scrollPositioning: 'timeline-scroll--positioning',
    older: 'timeline-older',
    firstUnread: 'timeline-first-unread',
    newBelow: 'timeline-new-below',
    composer: 'timeline-composer',
  }}
  reconnecting={reconnecting && !organizationUnavailable && effectiveStatus === 'ready'}
  {organizationUnavailable}
  channelUnavailable={s.status === 'unavailable'}
  loadErrorMessage={!search && loadFailed
    ? 'メッセージを読み込めませんでした。通信状況を確認して、もう一度お試しください。'
    : null}
  onretry={retryInitialLoad}
  {ongoToChannelList}
  {onrecheckmembership}
  {onswitchorganization}
  {positioning}
  positioningLabel="メッセージを読み込み中"
  bind:scrollEl
  {viewport}
  {viewportDisplayed}
  showOlder={Boolean(hasOlder && !targetUnavailable)}
  olderDisabled={Boolean(loadingOlder)}
  olderError={Boolean(olderError)}
  onloadolder={loadOlderWithAnchor}
  pinned={pin.pinned}
  newerCount={Math.max(scrollView.belowCount, search ? 0 : pState?.main.newerCount ?? 0)}
  onjumptobottom={() => void jumpToBottom().catch(console.error)}
  firstUnreadDirection={firstUnreadJump.direction}
  onjumpfirstunread={() => void firstUnreadJump.jump().catch(console.error)}
  {confirmReplaceId}
  returnFocusFallback={composerRef}
  onconfirmreplace={handleConfirmReplace}
  oncancelreplace={handleCancelReplace}
>
  {#snippet beforeOlder()}
    {#if !organizationUnavailable && !positioning && effectiveStatus === 'loading' && !scrollView.loadingTimedOut && (awaitingInitialSenders || (lines.length === 0 && mainPending.length === 0))}
      <Skeleton rows={4} label="メッセージを読み込み中" />
    {/if}
  {/snippet}

  {#if !awaitingInitialSenders && (lines.length > 0 || mainPending.length > 0)}
    <VirtualRows
      class="timeline-list"
      bind:this={rowWindow}
      items={lines}
      rowId={(line) => line.kind === 'message' ? line.message.id : `topic:${line.topicId}`}
      confirmedSeq={(line) => line.kind === 'message' ? line.message.created_seq : null}
      pendingItems={mainPending}
      pendingId={(p) => p.clientMessageId}
      pendingStatus={(p) => p.status}
      pendingClass="timeline-list__item"
      itemClass="timeline-list__item"
      container={scrollEl}
      label="メッセージ一覧"
      {viewport}
      rowCauses={sends.rowCauses}
      onmounted={(ids) => { mountedIds = ids; reportPresented() }}
      onvisible={reportPresented}
      onfocuslost={() => focusTarget(composerRef)}
    >
      {#snippet children(line)}
        {#if line.kind === 'message'}
          {#if displayFirstUnreadId === line.message.id}
            <ReadMarker />
          {/if}
          {@const rowReactions = reactions ? reactions.displayReactions(currentChannelId, line.message) : []}
          {@const rowAddDisabled = targetUnavailable || (reactionAddDisabled ?? sendDisabled)}
          {@const rowRemoveDisabled = targetUnavailable || reactionRemoveDisabled}
          {@const rowEditing = editState !== null && editState.origin === 'timeline' && editState.channelId === currentChannelId && editState.messageId === line.message.id && editState.conflict?.kind !== 'deleted' && !editState.generationReset}
          {@const rowCanEdit = canEditMessage({
            writesEnabled: Boolean(messageEdit?.writesEnabled),
            message: line.message,
            selfId,
            archived,
            unavailable: targetUnavailable || Boolean(channel.revoked),
            dmSendDisabled,
          })}
          {@const rowCanDelete = canDeleteMessage({
            writesEnabled: Boolean(onrequestdelete),
            message: line.message,
            selfId,
            canDeleteAny,
            archived,
            unavailable: targetUnavailable || Boolean(channel.revoked),
          })}
          <MessageRow
            senderId={line.message.sender}
            senderName={resolveSenderName ? resolveSenderName(line.message.sender) : undefined}
            createdAt={line.message.created_at}
            editedAt={line.message.edited_at}
            searchMatch={!isLinkSearch && searchId === line.message.id}
            highlighted={isLinkSearch && searchId === line.message.id}
            body={line.message.body ?? ''}
            bodyId={line.message.id}
            mentions={line.message.mentions}
            {resolveMentionName}
            {selfId}
            editing={rowEditing}
            editDraft={rowEditing ? editState!.draft : ''}
            editBusy={rowEditing ? editState!.busy : false}
            editError={rowEditing ? editState!.error : null}
            editConflict={rowEditing ? editState!.conflict : null}
            editSaveBlocked={rowEditing && editSaveBlocked}
            replyCount={replyCounts[line.message.reply_root_id ?? line.message.id] ?? null}
            reactions={rowReactions}
            reactionWritesEnabled={Boolean(reactions?.writesEnabled)}
            reactionAddDisabled={rowAddDisabled}
            reactionRemoveDisabled={rowRemoveDisabled}
            reactionError={reactions ? reactions.errorFor(currentChannelId, line.message.id) : null}
            saved={savedMessages ? savedMessages.isSaved(line.message.id) : false}
            saveDisabled={targetUnavailable || (savedMessages ? savedMessages.isPending(line.message.id) : false)}
            focusable
            rovingTabindex={rovingRowId === line.message.id ? 0 : -1}
            onopenreplies={onopenreplies && !targetUnavailable
              ? (opener) => onopenreplies(line.message, opener)
              : undefined}
            onquote={formatQuote && !composerDisabled
              ? () => { quoteMessage(line.message) }
              : undefined}
            oncopylink={oncopylink
              ? (opener) => oncopylink(currentChannelId, line.message, opener)
              : undefined}
            ontogglesave={savedMessages && !targetUnavailable
              ? () => { void savedMessages.toggleSave(currentChannelId, line.message.id) }
              : undefined}
            {onnavigate}
            onopenprofile={onopenprofile
              ? (memberId, fallbackName, opener) => onopenprofile(currentChannelId, line.message, memberId, fallbackName, opener)
              : undefined}
            onopenreactors={onopenreactors && !targetUnavailable
              ? (emoji, opener) => onopenreactors(currentChannelId, line.message, emoji, opener)
              : undefined}
            ontogglereaction={reactions?.writesEnabled && (!rowAddDisabled || !rowRemoveDisabled)
              ? (emoji) => {
                  const isRemove = rowReactions.some(r => r.emoji === emoji && r.reactedByMe)
                  if (isRemove ? rowRemoveDisabled : rowAddDisabled) return
                  reactions.toggle(currentChannelId, line.message, emoji)
                }
              : undefined}
            onopenreactionpicker={reactions?.writesEnabled && onopenreactionpicker && !rowAddDisabled
              ? (opener) => onopenreactionpicker(currentChannelId, line.message, opener)
              : undefined}
            onedit={rowCanEdit && messageEdit
              ? () => messageEdit.start(currentChannelId, line.message, 'timeline')
              : undefined}
            oneditinput={rowEditing && messageEdit ? (v) => messageEdit.setDraft(v) : undefined}
            oneditsave={rowEditing && messageEdit ? () => { if (!archived) void messageEdit.save().catch(console.error) } : undefined}
            oneditcancel={rowEditing && messageEdit ? () => { messageEdit.cancel() } : undefined}
            ondelete={rowCanDelete && onrequestdelete
              ? (opener) => {
                  const nextId = resolvePostDeleteFocusId(focusableMessageIds, line.message.id)
                  const sender = resolveSenderName ? resolveSenderName(line.message.sender) : ''
                  onrequestdelete(currentChannelId, line.message, sender, () => {
                    void tick().then(() => {
                      if (nextId && focusableMessageIds.includes(nextId)) void focusMessage(nextId).catch(console.error)
                      else focusTarget(composerRef)
                    })
                  }, opener)
                }
              : undefined}
            onrowfocus={() => {
              activeRowId = line.message.id
            }}
            onrowkeydown={handleRowKeydown}
          />
        {:else}
          {@const topicUnread = uState?.topics[line.topicId]?.unreadCount ?? null}
          <TopicSummaryLine
            topicId={line.topicId}
            name={line.baseline?.summary.name ?? 'トピック'}
            messageCount={line.messageCount ?? undefined}
            latestBody={line.latestMessage.body ?? ''}
            mentions={line.latestMessage.mentions}
            {resolveMentionName}
            mentionUnreadCount={uState?.topics[line.topicId]?.mentionUnreadCount ?? 0}
            unreadCount={topicUnread !== null && topicUnread > 0 ? topicUnread : 0}
            onclick={() => onopentopic?.(line.topicId)}
            onretry={!targetUnavailable && line.summaryError === 'retryable' && topics
              ? () => void topics.retrySummary(line.topicId).catch(console.error)
              : undefined}
          />
        {/if}
      {/snippet}
      {#snippet pendingRow(p)}
        {#if p.topicName}
          <p class="timeline-list__pending-topic">トピック: {p.topicName}</p>
        {/if}
        <MessageRow
          body={p.body}
          bodyId={p.clientMessageId}
          pendingStatus={p.status}
          retryable={p.retryable}
          failureCode={p.failureCode}
          {targetUnavailable}
          onretry={() => void channel.retry(p.clientMessageId).catch(console.error)}
          onrestore={sendDisabled ? undefined : () => handleRestoreRequest(p.clientMessageId)}
          ondiscard={() => handleDiscard(p.clientMessageId)}
        />
      {/snippet}
    </VirtualRows>
  {:else if !search && effectiveStatus === 'ready' && !organizationUnavailable}
    <EmptyState
      title="まだメッセージがありません。"
      description="下の入力欄から最初のメッセージを送信できます。"
    />
  {/if}
  {#if !search && tState?.main.hasNewer && !targetUnavailable && topics}
    <Button variant="secondary" onclick={() => void jumpToBottom().catch(console.error)}>最新のメッセージを読み込む</Button>
  {/if}

  {#if search && !targetUnavailable}
    <SearchAnchorStatus {search} onlatest={() => void jumpToBottom().catch(console.error)} />
  {/if}

  {#snippet composer()}
    {#if editState && messageEdit && editState.origin === 'timeline' && editState.channelId === currentChannelId && (editState.conflict?.kind === 'deleted' || editState.generationReset || !lines.some(l => l.kind === 'message' && l.message.id === editState.messageId))}
      <MessageEditForm
        value={editState.draft}
        busy={editState.busy}
        error={editState.error}
        conflict={editState.conflict}
        saveBlocked={editSaveBlocked}
        oninput={(v) => messageEdit.setDraft(v)}
        onsave={() => { if (!archived) void messageEdit.save().catch(console.error) }}
        oncancel={() => { messageEdit.cancel(); focusTarget(composerRef) }}
      />
    {/if}
    <Composer
      {members}
      {onmentionrequest}
      bind:textareaRef={composerRef}
      bind:topicInputRef
      allowTopicName={Boolean(topics)}
      value={cState.draft}
      topicValue={cState.topicDraft}
      error={cState.composerError}
      disabled={composerDisabled}
      oninput={(b) => channel.setDraft(b)}
      ontopicinput={(t) => channel.setTopicDraft(t)}
      onsubmit={handleSubmit}
      onarrowupempty={() => void focusMessage(focusableMessageIds.at(-1)).catch(console.error)}
    />
  {/snippet}
</TimelineFrame>

<style>
  .timeline-list__pending-topic {
    margin: 0;
    padding: var(--space-4) var(--space-8) 0;
    font-size: var(--font-size-12);
    font-weight: var(--font-weight-semibold);
    color: var(--text2);
  }
</style>
