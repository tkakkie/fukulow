<script lang="ts">
  import type { Member } from './api'
  import type { MentionName } from './mentions'
  import type { NavigationTarget } from './navigation-url'
  import { tick } from 'svelte'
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
  import ReplyMoveDialog from './ReplyMoveDialog.svelte'
  import VirtualRows from './ui/VirtualRows.svelte'
  import { focusTarget } from './focus-management'
  import type { MoveDestination, MoveResult } from './move-chain'
  import { type RepliesAdapter } from './replies.svelte'
  import { type ChannelSync } from './sync.svelte'
  import { createTimelineDraftController } from './timeline-draft'
  import {
    createTimelineScrollController,
    handleTimelineContainerScroll,
  } from './timeline-scroll'
  import { viewportAdapter } from './viewport.svelte'
  import type { TimelineSearchVisit } from './timeline-send'
  import { timelineSendAdapter } from './timeline-send.svelte'
  import { createTimelineViewController, type TimelineRowWindow } from './timeline-view'
  import type { TopicsAdapter } from './topics.svelte'
  import TimelineFrame from './TimelineFrame.svelte'
  import Button from './ui/Button.svelte'
  import EmptyState from './ui/EmptyState.svelte'
  import MessageEditForm from './ui/MessageEditForm.svelte'
  import MessageRow from './ui/MessageRow.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  // Renders one Reply chain's paged history and own Composer in the right-side panel without owning I/O or sync rules.
  let {
    channel,
    replies,
    topics = null,
    reactions = null,
    messageEdit = null,
    savedMessages = null,
    canDeleteAny = false,
    dmSendDisabled = false,
    moveChain,
    onannounce,
    channelId,
    anchorMessageId,
    searchReply = false,
    searchLinkReply = false,
    searchVisit,
    searchRoute,
    resolvedAnchor = null,
    replyTargetStatus = 'idle',
    selfId = '',
    organizationUnavailable = false,
    sendDisabled = false,
    reactionAddDisabled,
    reactionRemoveDisabled,
    archived = false,
    composerRef = $bindable(null),
    resolveSenderName,
    resolveMentionName,
    members = [],
    onmentionrequest,
    onopenreplies,
    formatQuote,
    oncopylink,
    onnavigate,
    onopenprofile,
    onopenreactors,
    onopenreactionpicker,
    onrequestdelete,
    onretrytarget,
    ongoToChannelList,
    onrecheckmembership,
    onswitchorganization,
    oncomposerdisabledchange,
  }: {
    channel: ChannelSync
    replies: RepliesAdapter
    topics?: TopicsAdapter | null
    reactions?: ReactionsAdapter | null
    messageEdit?: MessageEditAdapter | null
    savedMessages?: SavedMessagesAdapter | null
    canDeleteAny?: boolean
    dmSendDisabled?: boolean
    moveChain?: (channel: string, anchor: string, destination: MoveDestination) => Promise<MoveResult>
    onannounce?: (message: string) => void
    channelId: string
    anchorMessageId: string
    searchReply?: boolean
    searchLinkReply?: boolean
    searchVisit?: symbol
    searchRoute?: TimelineSearchVisit
    resolvedAnchor?: Message | null
    replyTargetStatus?: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
    selfId?: string
    organizationUnavailable?: boolean
    sendDisabled?: boolean
    reactionAddDisabled?: boolean
    reactionRemoveDisabled?: boolean
    archived?: boolean
    composerRef?: HTMLInputElement | HTMLTextAreaElement | null
    resolveSenderName?: (senderId: string) => string
    resolveMentionName?: MentionName
    members?: readonly Member[]
    onmentionrequest?: () => void
    onopenreplies?: (message: Message, opener?: HTMLElement | null) => void
    formatQuote?: (channelId: string, message: Message) => string | null
    oncopylink?: (channelId: string, message: Message, opener?: HTMLElement | null) => void
    onnavigate?: (target: NavigationTarget) => void
    onopenprofile?: (channelId: string, message: Message, memberId: string, fallbackName: string | undefined, opener: HTMLElement | null) => void
    onopenreactors?: (channelId: string, message: Message, emoji: ReactionEmoji, opener?: HTMLElement | null) => void
    onopenreactionpicker?: (channelId: string, message: Message, opener?: HTMLElement | null) => void
    onrequestdelete?: (channelId: string, message: Message, senderName: string, afterDelete: () => void, opener?: HTMLElement | null) => void
    onretrytarget?: () => void
    ongoToChannelList?: () => void
    onrecheckmembership?: () => void
    onswitchorganization?: () => void
    oncomposerdisabledchange?: (disabled: boolean) => void
  } = $props()

  const s = $derived(channel.timeline)
  const rState = $derived(replies.state)
  const tState = $derived(topics ? topics.state : null)
  const editState = $derived(messageEdit?.writesEnabled ? messageEdit.state : null)
  const editSaveBlocked = $derived(archived || Boolean(editState &&
    (editState.archived || editState.archiveStatePending || editState.conflictUnresolved || editState.generationReset)))

  let moveButtonRef = $state<HTMLButtonElement | null>(null)
  let moveDialog = $state<{ open: () => boolean } | null>(null)
  let moveBusy = $state(false)
  let moveNotice = $state<string | null>(null)

  let retained = $state<{
    key: string
    rootId: string | null
    topicId: string | null
    messages: Message[]
  }>({ key: '', rootId: null, topicId: null, messages: [] })

  const currentKey = $derived(`${channelId}:${anchorMessageId}`)
  const matchedAnchor = $derived(
    resolvedAnchor && resolvedAnchor.channel_id === channelId
      ? resolvedAnchor
      : searchReply ? null
      : rState.anchor?.id === anchorMessageId
        ? rState.anchor
        : (rState.messages.find((m) => m.id === anchorMessageId) ?? null),
  )
  const targetRootId = $derived(
    matchedAnchor
      ? (matchedAnchor.reply_root_id ?? matchedAnchor.id)
      : rState.rootId && (rState.rootId === anchorMessageId || rState.anchorId === anchorMessageId)
        ? rState.rootId
        : null,
  )
  const isCurrentAnchor = $derived(
    Boolean((!searchReply || resolvedAnchor) && rState.rootId && targetRootId && rState.rootId === targetRootId),
  )
  const isMoveInvalidated = $derived(isCurrentAnchor && rState.moveInvalidated)

  $effect(() => {
    const key = currentKey
    if (
      isCurrentAnchor &&
      !rState.moveInvalidated &&
      !rState.unavailable &&
      s.status !== 'unavailable' &&
      !organizationUnavailable
    ) {
      retained = {
        key,
        rootId: rState.rootId,
        topicId: rState.topicId,
        messages: rState.messages,
      }
    } else if (
      isMoveInvalidated ||
      (retained.key !== key &&
        !rState.unavailable &&
        s.status !== 'unavailable' &&
        !organizationUnavailable)
    ) {
      retained = { key, rootId: null, topicId: null, messages: [] }
    }
  })

  const isTargetResolved = $derived(
    Boolean(
      isCurrentAnchor ||
        matchedAnchor ||
        (retained.key === currentKey && retained.rootId !== null),
    ),
  )
  const effectiveRootId = $derived(
    (isCurrentAnchor ? rState.rootId : null) ??
      (matchedAnchor ? (matchedAnchor.reply_root_id ?? matchedAnchor.id) : null) ??
      (retained.key === currentKey ? retained.rootId : null) ??
      anchorMessageId,
  )
  const effectiveTopicId = $derived(
    isMoveInvalidated
      ? null
      : (isCurrentAnchor ? rState.topicId : null) ??
          (matchedAnchor ? matchedAnchor.topic_id : null) ??
          (retained.key === currentKey ? retained.topicId : null),
  )
  const useRetainedForUnavailable = $derived(
    (rState.unavailable || s.status === 'unavailable' || organizationUnavailable) &&
      retained.key === currentKey,
  )
  const historyMessages = $derived(
    isMoveInvalidated || (searchReply && !resolvedAnchor)
      ? []
      : isCurrentAnchor && !useRetainedForUnavailable
        ? rState.messages
        : useRetainedForUnavailable
          ? retained.messages
          : [],
  )
  // The active navigation anchor is retained separately from the bounded history, except deleted Replies never show.
  const visibleMessages = $derived.by(() => {
    const base = !isMoveInvalidated && isCurrentAnchor && rState.anchor?.id === anchorMessageId &&
      (!rState.anchor.deleted || rState.anchor.id === effectiveRootId) &&
      !historyMessages.some(m => m.id === anchorMessageId)
      ? [...historyMessages, rState.anchor].sort((a, b) => a.created_seq - b.created_seq)
      : historyMessages
    return base.filter(m => !m.deleted || m.id === effectiveRootId)
  })
  const replyCounts = $derived(replies.counts ?? {})
  const chainMessageIds = $derived(
    new Set([anchorMessageId, effectiveRootId, ...visibleMessages.map((m) => m.id)]),
  )
  const pending = $derived(
    s.pending.filter((p) => p.replyTo !== undefined && (p.replyRootId === effectiveRootId || chainMessageIds.has(p.replyTo))),
  )

  const channelUnavailable = $derived(s.status === 'unavailable' || rState.unavailable)
  const replyNotFound = $derived(
    !organizationUnavailable && !channelUnavailable && replyTargetStatus === 'unavailable',
  )
  const targetUnavailable = $derived(
    organizationUnavailable || channelUnavailable || replyNotFound,
  )
  let draftTarget = $state.raw<{ channelId: string; rootId: string; topicId: string | null } | null>(null)
  const previousDraftTarget = $derived(
    draftTarget?.channelId === channelId && draftTarget.rootId === effectiveRootId ? draftTarget : null,
  )
  const draftTopicId = $derived(isMoveInvalidated ? previousDraftTarget?.topicId ?? null : effectiveTopicId)
  const rc = $derived(channel.reply(effectiveRootId, draftTopicId))
  const composerState = $derived(rc.composer)

  $effect(() => {
    if (!isTargetResolved) return
    rc.migrateDraftFrom(anchorMessageId, null)
    if (!isCurrentAnchor || rState.chainVersion === undefined) return
    if (previousDraftTarget && previousDraftTarget.topicId !== draftTopicId) {
      rc.migrateDraftFrom(effectiveRootId, previousDraftTarget.topicId)
    }
    rc.reconcileDrafts()
    if (!previousDraftTarget || previousDraftTarget.topicId !== draftTopicId) {
      draftTarget = { channelId, rootId: effectiveRootId, topicId: draftTopicId }
    }
  })

  const targetResolution = $derived(
    !targetUnavailable && isCurrentAnchor && !isMoveInvalidated
      ? (replies.sendTarget
          ? replies.sendTarget(anchorMessageId)
          : {
              sendTargetId: rState.anchor && !rState.anchor.deleted ? rState.anchor.id : null,
              noLiveReplyReason: null,
            })
      : { sendTargetId: null, noLiveReplyReason: null },
  )
  const sendTargetId = $derived(targetResolution.sendTargetId)
  const noLiveReplyReason = $derived(targetResolution.noLiveReplyReason)
  const canSendReply = $derived(!targetUnavailable && sendTargetId !== null)
  const currentTopicName = $derived(
    effectiveTopicId
      ? (tState?.topics.find((t) => t.topicId === effectiveTopicId)?.baseline?.summary.name ?? 'トピック')
      : null,
  )
  const moveKey = $derived(`${channelId}:${effectiveRootId}`)

  let lastMoveKey = ''
  $effect(() => {
    const key = moveKey
    if (key !== lastMoveKey) {
      lastMoveKey = key
      moveNotice = null
    }
  })

  function openMoveDialog() {
    if (!topics || targetUnavailable) return
    moveNotice = null
    moveDialog?.open()
  }

  function executeMove(destination: MoveDestination): Promise<MoveResult> {
    return moveChain ? moveChain(channelId, anchorMessageId, destination) : replies.move(anchorMessageId, destination)
  }

  async function reloadChainForMove(): Promise<boolean> {
    scrollController.resetLoadingTimeout()
    if (!isCurrentAnchor) {
      onretrytarget?.()
      return false
    }
    await replies.loadMore().catch(console.error)
    return true
  }

  function handleMoved(message: string) {
    moveNotice = message
    onannounce?.(message)
  }

  const scrollController = createTimelineScrollController()
  const pin = viewportAdapter({
    onGeometry(element) {
      handleTimelineContainerScroll(element, scrollController, viewport.pinned)
    },
  })
  const viewport = pin.controller
  const subscribeScroll = createSubscriber((update) => scrollController.subscribe(update))
  const scrollView = $derived.by(() => {
    subscribeScroll()
    return scrollController.get()
  })

  $effect(() => () => scrollController.destroy())

  const hasError = $derived(
    !targetUnavailable &&
      ((isCurrentAnchor && rState.error) ||
        (!isCurrentAnchor && replyTargetStatus === 'error') ||
        scrollView.loadingTimedOut),
  )
  const chainLoadError = '返信のつながりを読み込めませんでした。通信状況を確認して、もう一度お試しください。'
  const moveChainReadFailed = $derived(
    !targetUnavailable && !rState.loading && (!isCurrentAnchor || rState.chainVersion === undefined) && hasError,
  )
  const isLoading = $derived(
    !targetUnavailable && !hasError && (!isCurrentAnchor || rState.loading || isMoveInvalidated),
  )
  const chainInitialLoading = $derived(
    !targetUnavailable && !hasError && (!isCurrentAnchor || isMoveInvalidated || (rState.loading && visibleMessages.length <= 1)),
  )
  const effectiveScrollStatus = $derived<'loading' | 'ready' | 'unavailable' | 'error'>(
    targetUnavailable
      ? 'unavailable'
      : hasError && visibleMessages.length === 0
        ? 'error'
        : chainInitialLoading
          ? 'loading'
          : 'ready',
  )

  let rowWindow = $state<TimelineRowWindow | null>(null)
  let scrollEl = $state<HTMLElement | null>(null)
  let confirmReplaceId = $state<string | null>(null)
  let activeRowId = $state<string | null>(null)
  const focusableMessageIds = $derived(visibleMessages.filter((m) => !m.deleted).map((m) => m.id))
  let mountedIds = $state<string[]>([])
  const rovingRowId = $derived(resolveRovingMessageId(focusableMessageIds.filter(id => mountedIds.includes(id)), activeRowId))

  // ReplyPanel omits `getPresentation` so reply chains never report read positions (`docs/ui.md` §8).
  const searchVisitToken = $derived(searchRoute?.visit ?? searchVisit)
  const viewportTarget = $derived(`${currentKey}/root:${effectiveRootId}`)
  const sends = timelineSendAdapter({
    viewport,
    getTarget: () => viewportTarget,
    getChannel: () => channel,
    getSearch: () => searchRoute,
    afterUpdate: tick,
    onPlacement: () => {
    },
    hasNewer: () => rState.hasNewer,
    loadLatest: isCurrent => replies.loadLatest(isCurrent),
    getVisit: () => searchVisitToken,
    bindPin: pinned => replies.bindPin(effectiveRootId, pinned),
    getRows: () => visibleMessages.map(message => ({ id: message.id, message })),
    getPending: () => pending,
  })
  const jumpToBottom = sends.latest

  const {
    focusMessage,
    handleRowKeydown,
    captureCurrentAnchor,
    applyScrollAction,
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
    revealBeforeApply: false,
  })



  $effect(() => {
    const syncMessages = chainInitialLoading ? [] : visibleMessages
    const pendingIds = chainInitialLoading ? [] : pending.map((p) => p.clientMessageId)
    const { action, anchor } = scrollController.sync({
      channelId: viewportTarget,
      visitId: searchVisitToken,
      displayed: scrollEl !== null,
      searchAnchorId: searchReply ? anchorMessageId : undefined,
      status: effectiveScrollStatus,
      messages: syncMessages,
      pendingIds,
      selfId,
      viewport: { pinned: viewport.pinned, followsTail: false },
    })
    const ticket = viewport.snapshot()
    void tick().then(() => {
      if (!viewport.canWrite(ticket) || searchReply) return
      if (action === 'scroll_bottom') applyScrollAction(action, anchor, undefined, ticket)
      else captureCurrentAnchor()
    }).catch(console.error)
  })

  function handleRetryLoad() {
    scrollController.resetLoadingTimeout()
    if (isCurrentAnchor) {
      void replies.loadMore().catch(console.error)
    } else {
      onretrytarget?.()
    }
  }

  async function loadOlder() {
    const ticket = viewport.beginNavigation()
    await replies.loadOlder()
    await tick()
    if (rState.rootId) await rowWindow?.reveal(rState.rootId, false, 'start', ticket)
  }

  let previousAnchorKey = ''
  let previousRootId: string | null = null
  let previousSearchVisit: symbol | undefined
  let revealAnchorKey = $state('')
  $effect(() => {
    const key = currentKey, root = targetRootId, visit = searchVisitToken
    if (!root) return
    if (previousAnchorKey !== key || previousSearchVisit !== visit) {
      const exitSameAnchor = previousAnchorKey === key && previousSearchVisit !== undefined && visit === undefined
      revealAnchorKey = !exitSameAnchor && (searchReply || previousRootId === root || matchedAnchor?.reply_root_id) ? key : ''
    }
    previousAnchorKey = key
    previousRootId = root
    previousSearchVisit = visit
  })
  $effect(() => {
    const key = currentKey, id = anchorMessageId, visit = searchVisitToken
    if (revealAnchorKey !== key || !isCurrentAnchor || chainInitialLoading || !rowWindow ||
      !visibleMessages.some(m => m.id === id)) return
    revealAnchorKey = ''
    const ticket = viewport.beginNavigation()
    void tick().then(async () => {
      if (currentKey !== key || searchVisitToken !== visit || !viewport.canWrite(ticket)) return
      const row = scrollEl?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)
      const rect = row?.getBoundingClientRect(), bounds = scrollEl?.getBoundingClientRect()
      if (!rect || !bounds || rect.top < bounds.top || rect.bottom > bounds.bottom) {
        await rowWindow?.reveal(id, searchLinkReply, 'start', ticket)
      } else if (searchLinkReply) {
        row?.querySelector<HTMLElement>('.ui-message-row')?.focus()
      }
      captureCurrentAnchor()
    }).catch(console.error)
  })

  const {
    handleDiscard,
    handleRestoreRequest,
    handleConfirmReplace,
    handleCancelReplace,
  } = createTimelineDraftController({
    getDraft: () => composerState.draft,
    setDraft: (d) => rc.setDraft(d),
    discard: (id) => channel.discard(id),
    restore: (id) => rc.restore(id),
    canRestore: (id) =>
      pending.some((entry) => entry.clientMessageId === id && entry.status === 'failed' && !entry.retryable),
    getComposerRef: () => composerRef,
    getConfirmReplaceId: () => confirmReplaceId,
    setConfirmReplaceId: (id) => {
      confirmReplaceId = id
    },
    afterUpdate: tick,
  })

  const showReplyUnavailableBanner = $derived(searchReply && replyNotFound)
  const composerDisabled = $derived(targetUnavailable || sendDisabled || Boolean(noLiveReplyReason))

  $effect(() => {
    oncomposerdisabledchange?.(composerDisabled)
  })

  export function quoteMessage(message: Message): boolean {
    if (composerDisabled || !formatQuote || message.deleted) return false
    const startChannelId = channelId
    const startRootId = effectiveRootId
    const startTopicId = effectiveTopicId
    return applyQuoteToComposer({
      quoteText: formatQuote(startChannelId, message),
      getDraft: () => composerState.draft,
      setDraft: (draft) => rc.setDraft(draft),
      getComposer: () => composerRef,
      isCurrent: () =>
        channelId === startChannelId &&
        effectiveRootId === startRootId &&
        effectiveTopicId === startTopicId &&
        !composerDisabled,
      afterUpdate: tick,
    })
  }

  export function insertMention(memberId: string): boolean {
    if (composerDisabled || !memberId) return false
    const startChannelId = channelId
    const startRootId = effectiveRootId
    const startTopicId = effectiveTopicId
    return applyMentionToComposer({
      memberId,
      getDraft: () => composerState.draft,
      setDraft: (draft) => rc.setDraft(draft),
      getComposer: () => composerRef,
      isCurrent: () =>
        channelId === startChannelId &&
        effectiveRootId === startRootId &&
        effectiveTopicId === startTopicId &&
        !composerDisabled,
      afterUpdate: tick,
    })
  }
  const showReplyEmptyUnavailable = $derived(
    !showReplyUnavailableBanner && replyNotFound && visibleMessages.length === 0 && pending.length === 0,
  )
  const showReplyInitialSkeleton = $derived(
    !showReplyUnavailableBanner &&
      !showReplyEmptyUnavailable &&
      isLoading &&
      !scrollView.loadingTimedOut &&
      visibleMessages.length === 0 &&
      pending.length === 0,
  )
  const showReplyBody = $derived(
    !showReplyUnavailableBanner && !showReplyEmptyUnavailable && !showReplyInitialSkeleton,
  )

  async function handleSubmit(): Promise<boolean> {
    if (!canSendReply || !sendTargetId) return false
    return sends.submit(observer => rc.submitObserved(observer, sendTargetId))
  }

</script>

<TimelineFrame
  variant="panel"
  rootTag="div"
  classes={{
    root: 'reply-panel',
    header: 'reply-panel__header',
    banner: 'reply-panel__banner',
    scroll: 'reply-panel__scroll',
    newBelow: 'reply-panel__new-below',
    composer: 'reply-panel__composer',
  }}
  {organizationUnavailable}
  {channelUnavailable}
  channelUnavailableVariant="replyPanel"
  loadErrorMessage={hasError ? chainLoadError : null}
  onretry={handleRetryLoad}
  {ongoToChannelList}
  {onrecheckmembership}
  {onswitchorganization}
  bind:scrollEl
  {viewport}
  showOlder={showReplyBody && rState.hasOlder && !targetUnavailable}
  olderLabel="以前の返信を読み込む"
  onloadolder={() => void loadOlder().catch(console.error)}
  pinned={pin.pinned}
  newerCount={Math.max(scrollView.belowCount, rState.newerCount)}
  onjumptobottom={() => void jumpToBottom().catch(console.error)}
  {confirmReplaceId}
  replaceDraftDescription="失敗したメッセージを編集欄に戻すと、現在入力中の下書きは上書きされます。"
  returnFocusFallback={composerRef}
  onconfirmreplace={handleConfirmReplace}
  oncancelreplace={handleCancelReplace}
>
  {#snippet headerExtra()}
    <div class="reply-panel__actions">
      {#if currentTopicName}
        <span class="reply-panel__topic-label">トピック: {currentTopicName}</span>
      {/if}
      {#if topics}
        <Button
          bind:buttonRef={moveButtonRef}
          variant="secondary"
          disabled={targetUnavailable || moveBusy}
          onclick={openMoveDialog}
        >
          トピックに移動
        </Button>
      {/if}
    </div>

    {#if moveNotice}
      <div class="reply-panel__banner">
        <StatusBanner tone="info" role={null} message={moveNotice} />
      </div>
    {/if}
  {/snippet}

  {#snippet beforeOlder()}
    {#if showReplyUnavailableBanner}
      <StatusBanner tone="danger" role="alert" message="このメッセージは表示できません。パネルを閉じてください。" />
    {:else if showReplyEmptyUnavailable}
      <EmptyState title="この返信のつながりは利用できません。" />
    {:else if showReplyInitialSkeleton}
      <Skeleton rows={3} label="返信のつながりを読み込み中" />
    {:else if replyNotFound}
      <EmptyState title="この返信のつながりは利用できません。" />
    {/if}
  {/snippet}

  {#if showReplyBody}
    {#if visibleMessages.length > 0 || pending.length > 0}
      <VirtualRows
        class="reply-panel__list"
        bind:this={rowWindow}
        items={visibleMessages}
        rowId={(m) => m.id}
        pendingItems={pending}
        pendingId={(p) => p.clientMessageId}
        pendingStatus={(p) => p.status}
        pendingClass="reply-panel__item"
        itemClass={(m) => m.id === effectiveRootId ? 'reply-panel__item reply-panel__item--root' : 'reply-panel__item'}
        container={scrollEl}
        label="返信のつながりのメッセージ一覧"
        {viewport}
        rowCauses={sends.rowCauses}
        onmounted={(ids) => { mountedIds = ids }}
        onfocuslost={() => focusTarget(composerRef)}
      >
        {#snippet children(m)}
          {@const rowReactions = !m.deleted && reactions ? reactions.displayReactions(channelId, m) : []}
          {@const rowAddDisabled = targetUnavailable || (reactionAddDisabled ?? sendDisabled)}
          {@const rowRemoveDisabled = targetUnavailable || (reactionRemoveDisabled ?? archived)}
          {@const rowEditing = !m.deleted && editState !== null && editState.origin === 'reply' && editState.channelId === channelId && editState.messageId === m.id && editState.conflict?.kind !== 'deleted' && !editState.generationReset}
          {@const rowCanEdit = canEditMessage({
            writesEnabled: Boolean(messageEdit?.writesEnabled),
            message: m,
            selfId,
            archived,
            unavailable: targetUnavailable || Boolean(channel.revoked),
            dmSendDisabled,
          })}
          {@const rowCanDelete = canDeleteMessage({
            writesEnabled: Boolean(onrequestdelete),
            message: m,
            selfId,
            canDeleteAny,
            archived,
            unavailable: targetUnavailable || Boolean(channel.revoked),
          })}
          <MessageRow
            deletedPlaceholder={m.deleted}
            searchMatch={searchReply && !searchLinkReply && m.id === anchorMessageId && !m.deleted}
            highlighted={searchLinkReply && m.id === anchorMessageId && !m.deleted}
            senderId={m.deleted ? undefined : m.sender}
            senderName={m.deleted ? undefined : (resolveSenderName ? resolveSenderName(m.sender) : undefined)}
            createdAt={m.deleted ? undefined : m.created_at}
            editedAt={m.deleted ? null : m.edited_at}
            body={m.deleted ? '' : (m.body ?? '')}
            bodyId={m.id}
            mentions={m.deleted ? [] : m.mentions}
            {resolveMentionName}
            {selfId}
            editing={rowEditing}
            editDraft={rowEditing ? editState!.draft : ''}
            editBusy={rowEditing ? editState!.busy : false}
            editError={rowEditing ? editState!.error : null}
            editConflict={rowEditing ? editState!.conflict : null}
            editSaveBlocked={rowEditing && editSaveBlocked}
            replyCount={m.deleted ? null : (replyCounts[m.reply_root_id ?? m.id] ?? null)}
            reactions={rowReactions}
            reactionWritesEnabled={!m.deleted && Boolean(reactions?.writesEnabled)}
            reactionAddDisabled={rowAddDisabled}
            reactionRemoveDisabled={rowRemoveDisabled}
            reactionError={!m.deleted && reactions ? reactions.errorFor(channelId, m.id) : null}
            saved={!m.deleted && savedMessages ? savedMessages.isSaved(m.id) : false}
            saveDisabled={targetUnavailable || (savedMessages ? savedMessages.isPending(m.id) : false)}
            focusable={!m.deleted}
            rovingTabindex={!m.deleted && rovingRowId === m.id ? 0 : -1}
            onopenreplies={!m.deleted && onopenreplies && !targetUnavailable
              ? (opener) => onopenreplies(m, opener)
              : undefined}
            onquote={!m.deleted && formatQuote && !composerDisabled
              ? () => { quoteMessage(m) }
              : undefined}
            oncopylink={!m.deleted && oncopylink
              ? (opener) => oncopylink(channelId, m, opener)
              : undefined}
            ontogglesave={!m.deleted && savedMessages && !targetUnavailable
              ? () => { void savedMessages.toggleSave(channelId, m.id) }
              : undefined}
            {onnavigate}
            onopenprofile={!m.deleted && onopenprofile
              ? (memberId, fallbackName, opener) => onopenprofile(channelId, m, memberId, fallbackName, opener)
              : undefined}
            onopenreactors={!m.deleted && onopenreactors && !targetUnavailable
              ? (emoji, opener) => onopenreactors(channelId, m, emoji, opener)
              : undefined}
            ontogglereaction={!m.deleted && reactions?.writesEnabled && (!rowAddDisabled || !rowRemoveDisabled)
              ? (emoji) => {
                  const isRemove = rowReactions.some(r => r.emoji === emoji && r.reactedByMe)
                  if (isRemove ? rowRemoveDisabled : rowAddDisabled) return
                  reactions.toggle(channelId, m, emoji)
                }
              : undefined}
            onopenreactionpicker={!m.deleted && reactions?.writesEnabled && onopenreactionpicker && !rowAddDisabled
              ? (opener) => onopenreactionpicker(channelId, m, opener)
              : undefined}
            onedit={rowCanEdit && messageEdit
              ? () => messageEdit.start(channelId, m, 'reply', effectiveRootId)
              : undefined}
            oneditinput={rowEditing && messageEdit ? (v) => messageEdit.setDraft(v) : undefined}
            oneditsave={rowEditing && messageEdit ? () => { if (!archived) void messageEdit.save().catch(console.error) } : undefined}
            oneditcancel={rowEditing && messageEdit ? () => { messageEdit.cancel() } : undefined}
            ondelete={rowCanDelete && onrequestdelete
              ? (opener) => {
                  const nextId = resolvePostDeleteFocusId(focusableMessageIds, m.id)
                  const sender = resolveSenderName ? resolveSenderName(m.sender) : ''
                  onrequestdelete(channelId, m, sender, () => {
                    void tick().then(() => {
                      if (nextId && focusableMessageIds.includes(nextId)) void focusMessage(nextId).catch(console.error)
                      else focusTarget(composerRef)
                    })
                  }, opener)
                }
              : undefined}
            onrowfocus={() => {
              if (!m.deleted) activeRowId = m.id
            }}
            onrowkeydown={handleRowKeydown}
          />
        {/snippet}
        {#snippet pendingRow(p)}
          <MessageRow
            body={p.body}
            bodyId={p.clientMessageId}
            pendingStatus={p.status}
            retryable={p.retryable}
            failureCode={p.failureCode}
            {targetUnavailable}
            onretry={() => void rc.retry(p.clientMessageId).catch(console.error)}
            onrestore={sendDisabled ? undefined : () => handleRestoreRequest(p.clientMessageId)}
            ondiscard={() => handleDiscard(p.clientMessageId)}
          />
        {/snippet}
      </VirtualRows>
    {/if}

    {#if isLoading && visibleMessages.length > 0}
      <Skeleton rows={2} label="返信のつながりを読み込み中" />
    {/if}

    {#if !targetUnavailable && isCurrentAnchor && rState.hasMore && !rState.error && !(rState.loading && visibleMessages.length <= 1)}
      <div class="reply-panel__more">
        <Button variant="secondary" disabled={rState.loading} onclick={() => void replies.loadMore().catch(console.error)}>
          さらに返信を読み込む
        </Button>
      </div>
    {/if}
  {/if}

  {#snippet composer()}
    {#if editState && messageEdit && editState.origin === 'reply' && editState.channelId === channelId && editState.originScopeId === effectiveRootId && (editState.conflict?.kind === 'deleted' || editState.generationReset || !visibleMessages.some(m => !m.deleted && m.id === editState.messageId))}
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
    {#if archived && !targetUnavailable}
      <StatusBanner message="このチャンネルはアーカイブされています。メッセージを送信できませんが、履歴は引き続き閲覧できます。" />
    {:else if noLiveReplyReason && !targetUnavailable}
      <StatusBanner message={noLiveReplyReason} />
    {/if}
    <Composer
      {members}
      {onmentionrequest}
      bind:textareaRef={composerRef}
      placeholder="返信を入力"
      value={composerState.draft}
      error={composerState.composerError}
      disabled={composerDisabled}
      submitDisabled={!canSendReply}
      oninput={(b) => rc.setDraft(b)}
      onsubmit={handleSubmit}
      onarrowupempty={() => void focusMessage(focusableMessageIds.at(-1)).catch(console.error)}
    />
  {/snippet}

  {#snippet extraDialogs()}
    <ReplyMoveDialog
      bind:this={moveDialog}
      bind:busy={moveBusy}
      {moveKey}
      {topics}
      {targetUnavailable}
      {isCurrentAnchor}
      chainVersionReady={rState.chainVersion !== undefined}
      chainLoading={rState.loading}
      chainReadFailed={moveChainReadFailed}
      {chainLoadError}
      {effectiveTopicId}
      returnFocusFallback={moveButtonRef ?? composerRef}
      onmove={executeMove}
      onreloadchain={reloadChainForMove}
      onmoved={handleMoved}
    />
  {/snippet}
</TimelineFrame>

<style>
  .reply-panel__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    padding: var(--space-8) var(--space-12) 0;
    min-width: 0;
  }

  .reply-panel__topic-label {
    font-size: var(--font-size-13);
    font-weight: var(--font-weight-medium);
    color: var(--text2);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .reply-panel__banner {
    padding: var(--space-8) var(--space-12) 0;
    min-width: 0;
  }

  :global(.reply-panel__item--root) {
    padding-bottom: var(--space-8);
    border-bottom: 1px solid var(--border);
  }

  .reply-panel__more {
    display: flex;
    justify-content: flex-start;
    min-width: 0;
  }
</style>
