<script lang="ts">
  import type { Channel, DmDiscovery, Member, Message, ReactionEmoji, SavedMessage, SearchHit } from './api'
  import type { MessageEditAdapter } from './message-edit.svelte'
  import type { ReactionsAdapter } from './reactions.svelte'
  import { formatUnavailableCountNotice } from './saved-messages'
  import type { SavedMessagesAdapter } from './saved-messages.svelte'
  import SavedMessagesView from './SavedMessagesView.svelte'
  import DmSendStatus from './DmSendStatus.svelte'
  import { formatAriaLabelWithShortcut } from './keymap-format'
  import type { MentionName } from './mentions'
  import type { MessageLinkState } from './message-link'
  import type { NavigationTarget } from './navigation-url'
  import type { RepliesAdapter } from './replies.svelte'
  import type { SearchState, SearchTarget } from './search'
  import type { SearchPresentation } from './search-anchor.svelte'
  import SearchBar from './SearchBar.svelte'
  import SearchResults from './SearchResults.svelte'
  import type { ChannelSync } from './sync.svelte'
  import Timeline from './Timeline.svelte'
  import type { TopicsAdapter } from './topics.svelte'
  import TopicView from './TopicView.svelte'
  import type { UnreadAdapter } from './unread.svelte'
  import Button from './ui/Button.svelte'
  import ChannelUnavailableBanner from './ui/ChannelUnavailableBanner.svelte'
  import Dialog from './ui/Dialog.svelte'
  import EmptyState from './ui/EmptyState.svelte'
  import MessageBody from './ui/MessageBody.svelte'
  import OrganizationUnavailableBanner from './ui/OrganizationUnavailableBanner.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  let {
    searchState,
    searchOpen = false,
    searchDisabled = false,
    selected,
    awaitingDmIdentity = false,
    conversationName = '',
    currentChannel = null,
    currentLive = false,
    currentTimelineUnavailable = false,
    currentTopics = null,
    currentProjection = null,
    currentReplies = null,
    currentUnread = null,
    reactions = null,
    messageEdit = null,
    savedMessages = null,
    savedOpen = false,
    canDeleteAny = false,
    dmSendDisabled = false,
    activeTopicId = null,
    resolvedTopicName = '',
    topicStatus = 'idle',
    messageLinkStatus = 'idle',
    search,
    organizationName,
    selfId = '',
    canRenewDm = false,
    dmLapsed = false,
    dmBusy = false,
    selectedArchived = false,
    archiveStatePending = false,
    sendDisabled = false,
    reactionAddDisabled,
    reactionRemoveDisabled,
    organizationUnavailable = false,
    reconnecting = false,
    channelListStatus,
    panelOpen = false,
    mainViewSelected = true,
    awaitingInitialSenders = false,
    members = [],
    resolveSenderName,
    resolveSearchContext = () => '',
    resolveSavedContext = () => '',
    resolveMentionName,
    searchInputRef = $bindable<HTMLInputElement | HTMLTextAreaElement | null>(null),
    searchResultsHeadingRef = $bindable<HTMLElement | null>(null),
    savedHeadingRef = $bindable<HTMLElement | null>(null),
    mainHeadingRef = $bindable<HTMLElement | null>(null),
    panelToggleBtn = $bindable<HTMLButtonElement | null>(null),
    composerRef = $bindable<HTMLInputElement | HTMLTextAreaElement | null>(null),
    topicInputRef = $bindable<HTMLInputElement | HTMLTextAreaElement | null>(null),
    timelineRef = $bindable<{ isPositioning(): boolean; canJumpFirstUnread(): boolean; jumpToFirstUnread(): Promise<boolean>; quoteMessage(message: Message): boolean; insertMention(memberId: string): boolean } | null>(null),
    onsearchinput,
    onsearchsubmit,
    onclosesearch,
    onopensearchresult,
    onopensaveditem,
    onloadmoresearch,
    onretrysearch,
    onbacktochannels,
    onbacktochannel,
    ontogglepanel,
    onrenewdm,
    onmentionrequest,
    onopentopic,
    onopenreplies,
    formatQuote,
    oncopylink,
    onnavigate,
    onopenprofile,
    onopenreactors,
    onopenreactionpicker,
    onrequestdelete,
    onretrytopicmeta,
    onretrymessagelink,
    ongoToChannelList,
    onrecheckmembership,
    onswitchorganization,
    onpositioningchange,
    oncomposerdisabledchange,
    onfirstunreadavailablechange,
  }: {
    searchState?: SearchState
    searchOpen?: boolean
    searchDisabled?: boolean
    selected?: Channel | DmDiscovery
    awaitingDmIdentity?: boolean
    conversationName?: string
    currentChannel?: ChannelSync | null
    currentLive?: boolean
    currentTimelineUnavailable?: boolean
    currentTopics?: TopicsAdapter | null
    currentProjection?: TopicsAdapter | null
    currentReplies?: RepliesAdapter | null
    currentUnread?: UnreadAdapter | null
    reactions?: ReactionsAdapter | null
    messageEdit?: MessageEditAdapter | null
    savedMessages?: SavedMessagesAdapter | null
    savedOpen?: boolean
    canDeleteAny?: boolean
    dmSendDisabled?: boolean
    activeTopicId?: string | null
    resolvedTopicName?: string
    topicStatus?: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
    messageLinkStatus?: MessageLinkState['status']
    search?: SearchPresentation
    organizationName?: string
    selfId?: string
    canRenewDm?: boolean
    dmLapsed?: boolean
    dmBusy?: boolean
    selectedArchived?: boolean
    archiveStatePending?: boolean
    sendDisabled?: boolean
    reactionAddDisabled?: boolean
    reactionRemoveDisabled?: boolean
    organizationUnavailable?: boolean
    reconnecting?: boolean
    channelListStatus: 'loading' | 'ready' | 'error'
    panelOpen?: boolean
    mainViewSelected?: boolean
    awaitingInitialSenders?: boolean
    members?: readonly Member[]
    resolveSenderName?: (senderId: string) => string
    resolveSearchContext?: (hit: SearchHit) => string
    resolveSavedContext?: (item: SavedMessage) => string
    resolveMentionName?: MentionName
    searchInputRef?: HTMLInputElement | HTMLTextAreaElement | null
    searchResultsHeadingRef?: HTMLElement | null
    savedHeadingRef?: HTMLElement | null
    mainHeadingRef?: HTMLElement | null
    panelToggleBtn?: HTMLButtonElement | null
    composerRef?: HTMLInputElement | HTMLTextAreaElement | null
    topicInputRef?: HTMLInputElement | HTMLTextAreaElement | null
    timelineRef?: { isPositioning(): boolean; canJumpFirstUnread(): boolean; jumpToFirstUnread(): Promise<boolean>; quoteMessage(message: Message): boolean; insertMention(memberId: string): boolean } | null
    onsearchinput?: (value: string) => void
    onsearchsubmit?: (value: string) => void
    onclosesearch?: () => void
    onopensearchresult?: (target: SearchTarget) => void
    onopensaveditem?: (item: SavedMessage) => void
    onloadmoresearch?: () => void
    onretrysearch?: () => void
    onbacktochannels?: () => void
    onbacktochannel?: () => void
    ontogglepanel?: () => void
    onrenewdm?: () => void
    onmentionrequest?: () => void
    onopentopic?: (topicId: string) => void
    onopenreplies?: (message: Message, opener?: HTMLElement | null) => void
    formatQuote?: (channelId: string, message: Message) => string | null
    oncopylink?: (channelId: string, message: Message, opener?: HTMLElement | null) => void
    onnavigate?: (target: NavigationTarget) => void
    onopenprofile?: (channelId: string, message: Message, memberId: string, fallbackName: string | undefined, opener: HTMLElement | null) => void
    onopenreactors?: (channelId: string, message: Message, emoji: ReactionEmoji, opener?: HTMLElement | null) => void
    onopenreactionpicker?: (channelId: string, message: Message, opener?: HTMLElement | null) => void
    onrequestdelete?: (channelId: string, message: Message, senderName: string, afterDelete: () => void, opener?: HTMLElement | null) => void
    onretrytopicmeta?: () => void
    onretrymessagelink?: () => void
    ongoToChannelList?: () => void
    onrecheckmembership?: () => void
    onswitchorganization?: () => void
    onpositioningchange?: (positioning: boolean) => void
    oncomposerdisabledchange?: (disabled: boolean) => void
    onfirstunreadavailablechange?: (available: boolean) => void
  } = $props()

  let confirmClearUnavailableOpen = $state(false)
  let clearUnavailableBtnRef = $state<HTMLButtonElement | null>(null)
  const savedState = $derived(savedMessages?.state ?? null)
</script>

<header class="main-card__header">
  {#if searchState && onsearchinput && onsearchsubmit}
    <div class="main-card__search">
      <SearchBar
        value={searchState.input}
        open={searchOpen}
        disabled={searchDisabled}
        bind:inputRef={searchInputRef}
        oninput={onsearchinput}
        onsubmit={onsearchsubmit}
      />
    </div>
  {/if}
  <div class="main-card__header-row">
    <div class="main-card__title-group">
      {#if searchOpen && searchState}
        <Button variant="quiet" onclick={onclosesearch}>
          <span aria-hidden="true">‹</span>
          <span>戻る</span>
        </Button>
        <h1
          class="main-card__title"
          tabindex="-1"
          bind:this={searchResultsHeadingRef}
        >
          検索結果
        </h1>
      {:else if savedOpen && savedState}
        <span class="mobile-only">
          <Button
            variant="icon"
            ariaLabel="チャンネル一覧へ戻る"
            onclick={onbacktochannels}
          >
            ‹
          </Button>
        </span>
        <h1
          class="main-card__title"
          tabindex="-1"
          bind:this={savedHeadingRef}
        >
          保存済み
        </h1>
      {:else}
        <span class="mobile-only">
          <Button
            variant="icon"
            ariaLabel="チャンネル一覧へ戻る"
            onclick={onbacktochannels}
          >
            ‹
          </Button>
        </span>
        {#if selected && currentChannel}
          {#if activeTopicId}
            <Button
              variant="quiet"
              onclick={onbacktochannel}
            >
              <span aria-hidden="true">‹</span>
              <span>チャンネルへ戻る</span>
            </Button>
            <span class="main-card__crumb"># {conversationName} ›</span>
          {/if}
          <h1 class="main-card__title" tabindex="-1" bind:this={mainHeadingRef}>
            {activeTopicId ? (resolvedTopicName || 'トピック') : conversationName}
          </h1>
        {:else if organizationUnavailable}
          <h1 class="main-card__title">{organizationName ?? 'fukulow'}</h1>
        {:else if awaitingDmIdentity}
          <h1 class="main-card__title">ダイレクトメッセージ</h1>
        {:else if channelListStatus === 'ready'}
          <h1 class="main-card__title">チャンネル</h1>
        {:else}
          <h1 class="main-card__title">fukulow</h1>
        {/if}
      {/if}
    </div>
    <div class="main-card__header-actions">
      {#if !searchOpen && !savedOpen && selected && currentChannel}
        <small class="live-status" data-testid="live-status" data-live={currentLive}>
          {currentLive ? 'リアルタイム接続済み' : 'リアルタイムに接続中…'}
        </small>
        {#if selected.kind !== 'dm' || panelOpen}
          <Button
            bind:buttonRef={panelToggleBtn}
            variant="icon"
            ariaLabel={formatAriaLabelWithShortcut(panelOpen ? 'パネルを閉じる' : 'パネルを開く', 'toggle-panel')}
            ariaExpanded={panelOpen}
            onclick={ontogglepanel}
          >
            ☰
          </Button>
        {/if}
      {/if}
    </div>
  </div>
  {#if !searchOpen && !savedOpen && !organizationUnavailable && currentChannel && !currentTimelineUnavailable && selected?.kind === 'channel' && selected.description}
    <div class="main-card__description">
      <MessageBody body={selected.description} format="description-preview" linkTabindex={0} {onnavigate} />
    </div>
  {/if}
</header>

{#if searchOpen && searchState && onopensearchresult && onloadmoresearch && onretrysearch}
  <div class="main-card__body">
    <SearchResults
      state={searchState}
      resolveContext={resolveSearchContext}
      resolveSender={resolveSenderName ?? ((id) => id)}
      onopenresult={onopensearchresult}
      onloadmore={onloadmoresearch}
      onretry={onretrysearch}
    />
  </div>
{:else if savedOpen && savedState && savedMessages && onopensaveditem}
  <div class="main-card__body">
    <SavedMessagesView
      {savedState}
      headingRef={savedHeadingRef}
      resolveContext={resolveSavedContext}
      resolveSender={resolveSenderName ?? ((id) => id)}
      {resolveMentionName}
      onopenitem={onopensaveditem}
      onunsave={(channelId, messageId) => { void savedMessages.unsave(channelId, messageId) }}
      onloadmore={() => { void savedMessages.loadMore() }}
      onretry={() => savedMessages.retryList()}
      onclearunavailable={() => { void savedMessages.clearUnavailable() }}
      {onnavigate}
    />
  </div>
{:else if selected && currentChannel}
  <div class="main-card__body">
    {#if selected.kind === 'dm'}
      <div class="main-card__notice">
        <DmSendStatus
          peer={selected.peer}
          lapsed={dmLapsed}
          canRenew={canRenewDm}
          busy={dmBusy}
          onrenew={() => onrenewdm?.()}
        />
      </div>
    {:else if (selectedArchived || archiveStatePending) && !organizationUnavailable && !currentTimelineUnavailable}
      <div class="main-card__notice">
        <StatusBanner message={selectedArchived
          ? 'このチャンネルはアーカイブされています。メッセージを送信できませんが、履歴は引き続き閲覧できます。'
          : 'チャンネルの状態を確認しています。確認が終わるまでメッセージを送信できません。'} />
      </div>
    {/if}
    {#if messageLinkStatus === 'not_found' && !organizationUnavailable && !currentTimelineUnavailable}
      <div class="main-card__notice">
        <StatusBanner tone="info" role={null} message="リンク先のメッセージは見つかりませんでした。" />
      </div>
    {:else if messageLinkStatus === 'error' && !organizationUnavailable && !currentTimelineUnavailable}
      <div class="main-card__notice">
        <StatusBanner
          tone="danger"
          role="alert"
          message="メッセージを読み込めませんでした。通信状況を確認して、もう一度お試しください。"
          actionLabel="再試行"
          onaction={onretrymessagelink}
        />
      </div>
    {/if}
    {#if savedState?.clearUnavailableNotice && !organizationUnavailable && !currentTimelineUnavailable}
      <div class="main-card__notice" data-testid="saved-clear-notice">
        <StatusBanner tone="info" message={savedState.clearUnavailableNotice} />
      </div>
    {/if}
    {#if savedState?.clearUnavailableError && !organizationUnavailable && !currentTimelineUnavailable}
      <div class="main-card__notice">
        <StatusBanner tone="danger" role="alert" message={savedState.clearUnavailableError} />
      </div>
    {/if}
    {#if savedState?.actionError && !organizationUnavailable && !currentTimelineUnavailable}
      <div class="main-card__notice" data-testid="saved-action-error">
        <StatusBanner tone="danger" role="alert" message={savedState.actionError.message} />
        {#if savedState.actionError.isLimit && savedState.unavailableCount > 0}
          <div class="main-card__saved-unavailable">
            <StatusBanner tone="info" message={formatUnavailableCountNotice(savedState.unavailableCount)} />
            <div>
              <Button
                bind:buttonRef={clearUnavailableBtnRef}
                variant="secondary"
                disabled={savedState.clearingUnavailable}
                onclick={() => { confirmClearUnavailableOpen = true }}
              >
                表示できない保存をまとめて解除
              </Button>
            </div>
          </div>
        {/if}
      </div>
    {/if}
    <div class="main-card__timeline">
      {#if activeTopicId && currentTopics}
        {#key `${selected.id}:${activeTopicId}`}
          <TopicView
            bind:this={timelineRef}
            channel={currentChannel}
            topics={currentTopics}
            replies={currentReplies}
            unread={currentUnread}
            {reactions}
            {messageEdit}
            {savedMessages}
            {canDeleteAny}
            archived={selectedArchived}
            channelId={selected.id}
            topicId={activeTopicId}
            topicName={resolvedTopicName}
            {topicStatus}
            {search}
            {selfId}
            viewSelected={mainViewSelected}
            {awaitingInitialSenders}
            {organizationUnavailable}
            {sendDisabled}
            reactionAddDisabled={reactionAddDisabled ?? sendDisabled}
            reactionRemoveDisabled={reactionRemoveDisabled ?? (selectedArchived || archiveStatePending)}
            {reconnecting}
            {resolveSenderName}
            {resolveMentionName}
            {members}
            {onmentionrequest}
            bind:composerRef={composerRef}
            {onopenreplies}
            {formatQuote}
            {oncopylink}
            {onnavigate}
            {onopenprofile}
            {onopenreactors}
            {onopenreactionpicker}
            {onrequestdelete}
            {onretrytopicmeta}
            {ongoToChannelList}
            {onrecheckmembership}
            {onswitchorganization}
            {onpositioningchange}
            {oncomposerdisabledchange}
            {onfirstunreadavailablechange}
          />
        {/key}
      {:else}
        {#key selected.id}
          <Timeline
            bind:this={timelineRef}
            channel={currentChannel}
            topics={currentTopics}
            projection={currentProjection}
            replies={currentReplies}
            unread={currentUnread}
            {reactions}
            {messageEdit}
            {savedMessages}
            {canDeleteAny}
            {dmSendDisabled}
            channelId={selected.id}
            archived={selectedArchived}
            {sendDisabled}
            reactionAddDisabled={reactionAddDisabled ?? sendDisabled}
            reactionRemoveDisabled={reactionRemoveDisabled ?? (selectedArchived || archiveStatePending)}
            {search}
            {selfId}
            viewSelected={mainViewSelected}
            {awaitingInitialSenders}
            {organizationUnavailable}
            {reconnecting}
            {resolveSenderName}
            {resolveMentionName}
            {members}
            {onmentionrequest}
            bind:composerRef={composerRef}
            bind:topicInputRef={topicInputRef}
            {onopentopic}
            {onopenreplies}
            {formatQuote}
            {oncopylink}
            {onnavigate}
            {onopenprofile}
            {onopenreactors}
            {onopenreactionpicker}
            {onrequestdelete}
            {ongoToChannelList}
            {onrecheckmembership}
            {onswitchorganization}
            {onpositioningchange}
            {oncomposerdisabledchange}
            {onfirstunreadavailablechange}
          />
        {/key}
      {/if}
    </div>
  </div>
{:else if organizationUnavailable}
  <div class="main-card__empty">
    <OrganizationUnavailableBanner {onrecheckmembership} {onswitchorganization} />
  </div>
{:else if awaitingDmIdentity && currentTimelineUnavailable}
  <div class="main-card__empty">
    <ChannelUnavailableBanner {ongoToChannelList} />
  </div>
{:else if channelListStatus === 'ready' && !awaitingDmIdentity}
  <div class="main-card__empty">
    <EmptyState
      title="チャンネルがありません。"
      description="チャンネル一覧から作成してください。"
      actionLabel="チャンネル一覧へ"
      onaction={ongoToChannelList}
    />
  </div>
{:else}
  <div class="main-card__empty">
    <Skeleton rows={4} label="読み込み中" />
  </div>
{/if}

<Dialog
  open={confirmClearUnavailableOpen}
  busy={Boolean(savedState?.clearingUnavailable)}
  title="表示できない保存をまとめて解除"
  description="削除されたメッセージや閲覧できなくなったメッセージの保存をまとめて解除します。この操作は取り消せません。"
  confirmLabel="解除する"
  cancelLabel="キャンセル"
  returnFocusFallback={clearUnavailableBtnRef ?? mainHeadingRef}
  onconfirm={() => {
    confirmClearUnavailableOpen = false
    void savedMessages?.clearUnavailable()
  }}
  oncancel={() => { confirmClearUnavailableOpen = false }}
/>

<style>
  .main-card__header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
    padding: var(--space-12) var(--space-16);
    min-width: 0;
  }

  /* Before the title row in DOM, Tab and visual order; shares its line when wide so the timeline keeps its height. */
  .main-card__search {
    display: flex;
    flex: 1 1 240px;
    max-width: 360px;
    min-width: 0;
  }

  @media (width < 600px) {
    .main-card__search {
      max-width: none;
    }
  }

  .main-card__header-row {
    display: flex;
    flex: 999 1 auto;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    min-width: 0;
  }

  .main-card__description {
    flex: 0 0 100%;
    min-width: 0;
  }

  .main-card__title-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }

  .main-card__crumb {
    font-size: var(--font-size-14);
    font-weight: var(--font-weight-medium);
    color: var(--text2);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .main-card__title {
    margin: 0;
    font-size: var(--font-size-17);
    font-weight: var(--font-weight-semibold);
    color: var(--text);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .main-card__header-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
    flex-shrink: 0;
    min-width: 0;
  }

  .live-status {
    font-size: var(--font-size-12);
    color: var(--muted);
  }

  .main-card__body {
    display: flex;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    height: 100%;
    overflow: hidden;
  }

  .main-card__notice {
    flex-shrink: 0;
    padding: 0 var(--space-16) var(--space-8);
    min-width: 0;
  }

  .main-card__saved-unavailable {
    display: grid;
    gap: var(--space-8);
    margin-top: var(--space-8);
    min-width: 0;
  }

  .main-card__timeline {
    flex: 1 1 0;
    min-height: 0;
    min-width: 0;
  }

  .main-card__empty {
    padding: var(--space-16);
    min-width: 0;
  }

  .mobile-only {
    display: none;
  }

  @media (width < 600px) {
    .mobile-only {
      display: inline-flex;
    }
  }
</style>
