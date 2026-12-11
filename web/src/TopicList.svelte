<script lang="ts">
  import type { MentionName } from './mentions'
  import { filterLoadedTopics } from './topic-filter'
  import type { TopicsAdapter } from './topics.svelte'
  import type { UnreadAdapter } from './unread.svelte'
  import Button from './ui/Button.svelte'
  import EmptyState from './ui/EmptyState.svelte'
  import Input from './ui/Input.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'
  import TopicSummaryLine from './ui/TopicSummaryLine.svelte'

  let {
    topics,
    resolveMentionName,
    unread = null,
    organizationId,
    channelId,
    activeTopicId = null,
    unavailable = false,
    revoked = false,
    onselecttopic,
    onstartnewtopic,
  }: {
    topics: TopicsAdapter
    resolveMentionName?: MentionName
    unread?: UnreadAdapter | null
    organizationId?: string
    channelId?: string
    activeTopicId?: string | null
    unavailable?: boolean
    revoked?: boolean
    onselecttopic: (topicId: string) => void
    onstartnewtopic?: () => void
  } = $props()

  const topicState = $derived(topics.state)
  const uState = $derived(unread ? unread.state : null)
  const isUnavailable = $derived(unavailable || revoked || topicState.unavailable)
  const orderedTopics = $derived([...topicState.topics].reverse())
  const hasOlderPages = $derived(topicState.list.asOfSeq !== undefined && topicState.list.hasMore)
  let filterQuery = $state('')
  let filterInputRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  // Keeps the cleared field (and its focus) mounted when no loaded Topic remains.
  let keepFilterOpen = $state(false)
  const showFilter = $derived(orderedTopics.length > 0 || filterQuery.length > 0 || keepFilterOpen)
  const filteredTopics = $derived(
    filterLoadedTopics(orderedTopics, filterQuery, (t) => t.baseline?.summary.name),
  )
  const resetScopeKey = $derived(`${organizationId ?? ''}\0${channelId ?? ''}`)
  let lastResetScope: { key: string; topics: TopicsAdapter } | null = null

  function clearFilter() {
    keepFilterOpen = orderedTopics.length === 0
    filterQuery = ''
    filterInputRef?.focus()
  }

  $effect(() => {
    const scopeKey = resetScopeKey
    const currentTopics = topics
    if (
      lastResetScope !== null &&
      (lastResetScope.key !== scopeKey || lastResetScope.topics !== currentTopics)
    ) {
      filterQuery = ''
      keepFilterOpen = false
    }
    lastResetScope = { key: scopeKey, topics: currentTopics }
  })

  $effect(() => {
    if (isUnavailable) {
      filterQuery = ''
      keepFilterOpen = false
    }
  })

  $effect(() => {
    if (isUnavailable) return
    if (topicState.list.asOfSeq === undefined && !topicState.list.loading && !topicState.list.error) {
      void topics.loadList()
    }
    for (const topic of topicState.topics) {
      if (topic.baseline === null && topic.summaryError === null) {
        void topics.ensureSummary(topic.topicId)
      }
    }
  })
</script>

<div class="topic-list-panel">
  {#if isUnavailable}
    <StatusBanner tone="danger" role="alert" message="このチャンネルは利用できません。" />
  {:else}
    {#if topicState.list.asOfSeq === undefined && topicState.list.error}
      <StatusBanner
        tone="danger"
        role="alert"
        message="トピックを読み込めませんでした。通信状況を確認して、もう一度お試しください。"
        actionLabel="再試行"
        onaction={() => void topics.loadList()}
      />
    {/if}

    {#if showFilter}
      {#if onstartnewtopic}
        <div class="topic-list-panel__actions">
          <Button variant="secondary" onclick={onstartnewtopic}>＋ 新しいトピック</Button>
        </div>
      {/if}

      <div class="topic-list-panel__filter">
        <div class="topic-list-panel__filter-field">
          <Input
            type="text"
            ariaLabel="読み込み済みのトピックを絞り込む"
            placeholder="読み込み済みのトピックを絞り込む"
            autocomplete="off"
            bind:value={filterQuery}
            bind:inputRef={filterInputRef}
            onblur={() => (keepFilterOpen = false)}
          />
        </div>
        {#if filterQuery.length > 0}
          <Button variant="secondary" onclick={clearFilter}>絞り込みを解除</Button>
        {/if}
      </div>

      {#if filteredTopics.length > 0}
        <ul class="topic-list-panel__list" aria-label="トピック一覧">
          {#each filteredTopics as t (t.topicId)}
            {@const topicUnread = uState?.topics[t.topicId]?.unreadCount ?? null}
            <li class="topic-list-panel__item">
              <TopicSummaryLine
                topicId={t.topicId}
                selected={activeTopicId === t.topicId}
                name={t.baseline?.summary.name ?? 'トピック'}
                messageCount={t.messageCount ?? undefined}
                latestBody={t.latestMessage.body ?? ''}
                mentions={t.latestMessage.mentions}
                {resolveMentionName}
                mentionUnreadCount={uState?.topics[t.topicId]?.mentionUnreadCount ?? 0}
                unreadCount={topicUnread !== null && topicUnread > 0 ? topicUnread : 0}
                onclick={() => onselecttopic(t.topicId)}
                onretry={!isUnavailable && t.summaryError === 'retryable'
                  ? () => void topics.retrySummary(t.topicId)
                  : undefined}
              />
            </li>
          {/each}
        </ul>
      {:else if filterQuery.length > 0}
        <EmptyState title="読み込み済みのトピックに一致する名前がありません。" />
      {/if}
    {/if}

    {#if orderedTopics.length === 0 && filterQuery.length === 0}
      {#if topicState.list.loading}
        <Skeleton rows={3} label="トピックを読み込み中" />
      {:else if !topicState.list.error && !hasOlderPages}
        <EmptyState
          title="まだトピックがありません。"
          description="メッセージ入力欄でトピック名を指定して最初のメッセージを送信すると、トピックが作成されます。"
          actionLabel={onstartnewtopic ? '新しいトピックを作成' : undefined}
          onaction={onstartnewtopic}
        />
      {/if}
    {/if}

    {#if hasOlderPages}
      <div class="topic-list-panel__older">
        <Button variant="secondary" disabled={topicState.list.loading} onclick={() => void topics.loadList()}>
          以前のトピックを読み込む
        </Button>
        {#if topicState.list.error}
          <StatusBanner
            tone="danger"
            role="alert"
            message="以前のトピックを読み込めませんでした。通信状況を確認して、もう一度お試しください。"
            actionLabel="再試行"
            onaction={() => void topics.loadList()}
          />
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .topic-list-panel {
    display: grid;
    gap: var(--space-12);
    min-width: 0;
  }

  .topic-list-panel__actions {
    display: flex;
    justify-content: flex-start;
    min-width: 0;
  }

  .topic-list-panel__filter {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }

  .topic-list-panel__filter-field {
    flex: 1 1 10rem;
    min-width: 0;
  }

  .topic-list-panel__list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  .topic-list-panel__item {
    min-width: 0;
  }

  .topic-list-panel__item:has(:global([aria-current='true'])) {
    border-radius: var(--radius-10);
    outline: 2px solid var(--primary);
    outline-offset: 1px;
  }

  .topic-list-panel__older {
    display: grid;
    justify-items: start;
    gap: var(--space-8);
    min-width: 0;
  }
</style>
