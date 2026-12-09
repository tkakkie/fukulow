<script lang="ts">
  import type { DisplayIdentity, ReactionEmoji } from '../api'
  import { senderName } from '../authors'
  import type { FocusableTarget } from '../focus-management'
  import { reactionEmojiLabel } from '../reaction-emoji'
  import Button from './Button.svelte'
  import Dialog from './Dialog.svelte'
  import EmptyState from './EmptyState.svelte'
  import Skeleton from './Skeleton.svelte'
  import StatusBanner from './StatusBanner.svelte'

  let {
    open = false,
    emoji = null,
    members = [],
    hasMore = false,
    loading = false,
    error = null,
    retryable = false,
    returnFocusFallback = null,
    onloadmore,
    onretry,
    onclose,
  }: {
    open?: boolean
    emoji?: ReactionEmoji | null
    members?: readonly DisplayIdentity[]
    hasMore?: boolean
    loading?: boolean
    error?: string | null
    retryable?: boolean
    returnFocusFallback?: FocusableTarget | null
    onloadmore?: () => void
    onretry?: () => void
    onclose?: () => void
  } = $props()

  const title = $derived(emoji ? `${emoji} ${reactionEmojiLabel(emoji)} のリアクション` : 'リアクションしたメンバー')

  let rootEl: HTMLDivElement | undefined = $state()
  let loadMoreFocused = false

  function loadMore() {
    loadMoreFocused = true
    onloadmore?.()
  }

  // The load-more button is disabled while loading and removed after the last page, which drops focus to <body>
  // where the dialog's Escape and Tab handling cannot see it; keep focus in the scrollable body instead (docs/ui.md §9).
  $effect(() => {
    void hasMore
    void loading
    void error
    if (!loadMoreFocused || !rootEl) return
    const active = document.activeElement
    if (active && active !== document.body && rootEl.contains(active)) return
    loadMoreFocused = false
    const region = rootEl.closest<HTMLElement>('[role="region"]')
    if (region && (!active || active === document.body)) region.focus()
  })
</script>

<Dialog
  {open}
  {title}
  cancelLabel="閉じる"
  scrollableBodyLabel="リアクションしたメンバー"
  {returnFocusFallback}
  oncancel={onclose}
>
  <div class="ui-reactor-dialog" bind:this={rootEl}>
    {#if loading && members.length === 0}
      <Skeleton rows={3} label="リアクションしたメンバーを読み込み中" />
    {:else if error && members.length === 0}
      <StatusBanner
        tone="danger"
        role="alert"
        message={error}
        actionLabel={retryable ? '再試行' : undefined}
        onaction={retryable ? onretry : undefined}
      />
    {:else if members.length === 0}
      <EmptyState title="リアクションしたメンバーはいません。" />
    {:else}
      <ul class="ui-reactor-list" aria-label="リアクションしたメンバー">
        {#each members as member (member.id)}
          <li class="ui-reactor-list__item">{senderName(member)}</li>
        {/each}
      </ul>
      {#if error}
        <StatusBanner
          tone="danger"
          role="alert"
          message={error}
          actionLabel={retryable ? '再試行' : undefined}
          onaction={retryable ? onretry : undefined}
        />
      {/if}
      {#if hasMore && !error}
        <div class="ui-reactor-dialog__more">
          <Button variant="secondary" disabled={loading} onclick={loadMore}>
            {loading ? '読み込み中…' : 'さらに読み込む'}
          </Button>
        </div>
      {/if}
    {/if}
  </div>
</Dialog>

<style>
  .ui-reactor-dialog {
    display: grid;
    gap: var(--space-12);
    min-width: 0;
  }

  .ui-reactor-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }

  .ui-reactor-list__item {
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius-8);
    background-color: var(--bg);
    color: var(--text);
    font-size: var(--font-size-14);
    overflow-wrap: anywhere;
  }

  .ui-reactor-dialog__more {
    display: flex;
    justify-content: center;
  }
</style>
