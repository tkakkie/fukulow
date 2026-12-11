<script lang="ts">
  import ChannelMuteRefusal from './ChannelMuteRefusal.svelte'
  import type { Channel, DmDiscovery, Member, Message, ReactionEmoji } from './api'
  import type { MessageEditAdapter } from './message-edit.svelte'
  import type { ReactionsAdapter } from './reactions.svelte'
  import type { SavedMessagesAdapter } from './saved-messages.svelte'
  import type { TimelineSearchVisit } from './timeline-send'
  import type { channelMembersAdapter } from './channel-members.svelte'
  import ChannelMembers from './ChannelMembers.svelte'
  import ChannelOverview from './ChannelOverview.svelte'
  import type { MentionName } from './mentions'
  import type { NavigationTarget } from './navigation-url'
  import type { MoveDestination, MoveResult } from './move-chain'
  import type { RepliesAdapter } from './replies.svelte'
  import ReplyPanel from './ReplyPanel.svelte'
  import type { ChannelSync } from './sync.svelte'
  import TopicList from './TopicList.svelte'
  import type { TopicsAdapter } from './topics.svelte'
  import type { UnreadAdapter } from './unread.svelte'
  import EmptyState from './ui/EmptyState.svelte'
  import type { PanelTabId } from './ui/Panel.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  let {
    mode,
    activeTab,
    organizationId,
    selected,
    currentChannel = null,
    currentTopics = null,
    currentReplies = null,
    currentUnread = null,
    reactions = null,
    messageEdit = null,
    savedMessages = null,
    canDeleteAny = false,
    dmSendDisabled = false,
    channelMemberModel,
    moveChain,
    activeTopicId = null,
    activeReplyMessageId = null,
    resolvedReplyAnchor = null,
    replyTargetStatus = 'idle',
    searchReply = false,
    searchLinkReply = false,
    searchVisit,
    searchRoute,
    selfId,
    organizationUnavailable = false,
    currentTimelineUnavailable = false,
    sendDisabled = false,
    reactionAddDisabled,
    reactionRemoveDisabled,
    selectedArchived = false,
    archiveStatePending = false,
    muteRefused = false,
    mute,
    onsetmute,
    members = [],
    resolveSenderName,
    resolveMentionName,
    replyComposerRef = $bindable<HTMLInputElement | HTMLTextAreaElement | null>(null),
    replyPanelRef = $bindable<{ quoteMessage(message: Message): boolean; insertMention(memberId: string): boolean } | null>(null),
    onannounce,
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
    onretryreplyload,
    ongoToChannelList,
    onrecheckmembership,
    onswitchorganization,
    onselecttopic,
    onstartnewtopic,
    onrename,
    onarchive,
    onrestore,
    oncomposerdisabledchange,
  }: {
    mode: 'reply' | 'tabs'
    activeTab: PanelTabId
    organizationId?: string
    selected?: Channel | DmDiscovery
    currentChannel?: ChannelSync | null
    currentTopics?: TopicsAdapter | null
    currentReplies?: RepliesAdapter | null
    currentUnread?: UnreadAdapter | null
    reactions?: ReactionsAdapter | null
    messageEdit?: MessageEditAdapter | null
    savedMessages?: SavedMessagesAdapter | null
    canDeleteAny?: boolean
    dmSendDisabled?: boolean
    channelMemberModel?: ReturnType<typeof channelMembersAdapter>
    moveChain?: (channel: string, anchor: string, destination: MoveDestination) => Promise<MoveResult>
    activeTopicId?: string | null
    activeReplyMessageId?: string | null
    resolvedReplyAnchor?: Message | null
    replyTargetStatus?: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'
    searchReply?: boolean
    searchLinkReply?: boolean
    searchVisit?: symbol
    searchRoute?: TimelineSearchVisit
    selfId?: string
    organizationUnavailable?: boolean
    currentTimelineUnavailable?: boolean
    sendDisabled?: boolean
    reactionAddDisabled?: boolean
    reactionRemoveDisabled?: boolean
    selectedArchived?: boolean
    archiveStatePending?: boolean
    muteRefused?: boolean
    mute?: { muted: boolean; disabled: boolean }
    onsetmute?: (muted: boolean) => void
    members?: Member[]
    resolveSenderName?: (senderId: string) => string
    resolveMentionName?: MentionName
    replyComposerRef?: HTMLInputElement | HTMLTextAreaElement | null
    replyPanelRef?: { quoteMessage(message: Message): boolean; insertMention(memberId: string): boolean } | null
    onannounce?: (message: string) => void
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
    onretryreplyload?: () => void
    ongoToChannelList?: () => void
    onrecheckmembership?: () => void
    onswitchorganization?: () => void
    onselecttopic: (topicId: string) => void
    onstartnewtopic?: () => void
    onrename: (name: string) => Promise<string | null>
    onarchive: () => Promise<string | null>
    onrestore: () => Promise<string | null>
    oncomposerdisabledchange?: (disabled: boolean) => void
  } = $props()

  const channelUnavailable = $derived(organizationUnavailable || currentTimelineUnavailable)
</script>

{#if muteRefused}
  <ChannelMuteRefusal />
{/if}

{#if mode === 'reply'}
  {#if currentReplies && currentChannel && selected && activeReplyMessageId}
    <ReplyPanel
      bind:this={replyPanelRef}
      channel={currentChannel}
      replies={currentReplies}
      topics={currentTopics}
      {reactions}
      {messageEdit}
      {savedMessages}
      {canDeleteAny}
      {dmSendDisabled}
      {moveChain}
      {onannounce}
      channelId={selected.id}
      anchorMessageId={activeReplyMessageId}
      resolvedAnchor={resolvedReplyAnchor}
      {replyTargetStatus}
      {searchReply}
      {searchLinkReply}
      {searchVisit}
      {searchRoute}
      selfId={selfId ?? ''}
      {organizationUnavailable}
      {sendDisabled}
      reactionAddDisabled={reactionAddDisabled ?? sendDisabled}
      reactionRemoveDisabled={reactionRemoveDisabled ?? (selectedArchived || archiveStatePending)}
      archived={selectedArchived}
      bind:composerRef={replyComposerRef}
      {resolveSenderName}
      {resolveMentionName}
      {members}
      {onmentionrequest}
      {onopenreplies}
      {formatQuote}
      {oncopylink}
      {onnavigate}
      {onopenprofile}
      {onopenreactors}
      {onopenreactionpicker}
      {onrequestdelete}
      {onretrytarget}
      {ongoToChannelList}
      {onrecheckmembership}
      {onswitchorganization}
      {oncomposerdisabledchange}
    />
  {:else if replyTargetStatus === 'loading'}
    <Skeleton rows={3} label="返信のつながりを読み込み中" />
  {:else if replyTargetStatus === 'error'}
    <StatusBanner
      tone="danger"
      role="alert"
      message="返信のつながりを読み込めませんでした。"
      actionLabel="再試行"
      onaction={onretryreplyload}
    />
  {:else}
    <EmptyState
      title={replyTargetStatus === 'unavailable' ? 'この返信のつながりは利用できません。' : '返信のつながりの表示は準備中です。'}
    />
  {/if}
{:else if activeTab === 'topics'}
  {#if currentTopics && selected?.kind === 'channel'}
    <TopicList
      {organizationId}
      {resolveMentionName}
      topics={currentTopics}
      unread={currentUnread}
      channelId={selected.id}
      {activeTopicId}
      unavailable={channelUnavailable}
      revoked={Boolean(currentChannel?.revoked)}
      {onselecttopic}
      onstartnewtopic={channelUnavailable || sendDisabled ? undefined : onstartnewtopic}
    />
  {:else}
    <EmptyState title="チャンネルを選んでください。" />
  {/if}
{:else if activeTab === 'overview'}
  {#if selected?.kind === 'channel'}
    <ChannelOverview
      channel={selected}
      unavailable={channelUnavailable}
      pending={archiveStatePending}
      {mute}
      {onsetmute}
      {onrename}
      {onarchive}
      {onrestore}
      {onannounce}
    />
  {:else}
    <EmptyState title="チャンネルを選んでください。" />
  {/if}
{:else}
  {#if channelMemberModel && selected?.kind === 'channel' && selfId !== undefined}
    <ChannelMembers
      model={channelMemberModel}
      channel={selected}
      self={selfId}
      candidates={members}
    />
  {:else}
    <EmptyState title="チャンネルを選んでください。" />
  {/if}
{/if}
