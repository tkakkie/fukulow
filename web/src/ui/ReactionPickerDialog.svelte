<script lang="ts">
  import type { ReactionEmoji } from '../api'
  import type { FocusableTarget } from '../focus-management'
  import { reactionEmoji } from '../reaction-emoji'
  import { MAX_DISTINCT_REACTIONS, type DisplayReaction } from '../reactions'
  import Dialog from './Dialog.svelte'

  let {
    open = false,
    currentReactions = [],
    returnFocusFallback = null,
    onselect,
    onclose,
  }: {
    open?: boolean
    currentReactions?: readonly DisplayReaction[]
    returnFocusFallback?: FocusableTarget | null
    onselect?: (emoji: ReactionEmoji) => void
    onclose?: () => void
  } = $props()

  const existingSet = $derived(new Set<ReactionEmoji>(currentReactions.map(r => r.emoji)))
  const ownSet = $derived(new Set<ReactionEmoji>(currentReactions.filter(r => r.reactedByMe).map(r => r.emoji)))
  const limitReached = $derived(currentReactions.length >= MAX_DISTINCT_REACTIONS)
</script>

<Dialog
  {open}
  title="リアクションを追加"
  cancelLabel="閉じる"
  scrollableBodyLabel="絵文字一覧"
  {returnFocusFallback}
  oncancel={onclose}
>
  <div class="ui-reaction-picker">
    {#if limitReached}
      <p class="ui-reaction-picker__hint">
        1つのメッセージに追加できるリアクションは20種類までです。既存のリアクションには追加できます。
      </p>
    {/if}
    <div class="ui-reaction-picker__grid" role="group" aria-label="絵文字一覧">
      {#each reactionEmoji as item (item.emoji)}
        {@const selected = ownSet.has(item.emoji)}
        {@const disabled = limitReached && !existingSet.has(item.emoji)}
        <button
          type="button"
          class="ui-reaction-picker__item"
          {disabled}
          aria-pressed={selected}
          aria-label={`${item.label}${selected ? '（リアクション済み）' : ''}`}
          onclick={() => {
            onselect?.(item.emoji)
            onclose?.()
          }}
        >
          <span class="ui-reaction-picker__emoji" aria-hidden="true">{item.emoji}</span>
          <span class="ui-reaction-picker__label">{item.label}</span>
        </button>
      {/each}
    </div>
  </div>
</Dialog>

<style>
  .ui-reaction-picker {
    display: grid;
    gap: var(--space-12);
    min-width: 0;
  }

  .ui-reaction-picker__hint {
    margin: 0;
    font-size: var(--font-size-13);
    color: var(--text2);
    overflow-wrap: anywhere;
  }

  .ui-reaction-picker__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(108px, 1fr));
    gap: var(--space-8);
    min-width: 0;
  }

  .ui-reaction-picker__item {
    display: inline-flex;
    align-items: center;
    gap: var(--space-8);
    min-height: var(--touch-target);
    padding: var(--space-8);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-10);
    background-color: var(--bg);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: var(--font-size-13);
    cursor: pointer;
    text-align: left;
    min-width: 0;
    transition: background-color var(--duration-fast) var(--ease-out);
  }

  .ui-reaction-picker__item:hover:not(:disabled) {
    background-color: var(--hover);
  }

  .ui-reaction-picker__item[aria-pressed='true'] {
    background-color: var(--tint);
    color: var(--on-tint);
    border-color: var(--primary);
  }

  .ui-reaction-picker__item:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .ui-reaction-picker__item:focus-visible {
    outline: var(--focus-ring);
    outline-offset: var(--focus-offset);
  }

  .ui-reaction-picker__emoji {
    flex-shrink: 0;
    font-size: var(--font-size-17);
    line-height: 1;
  }

  .ui-reaction-picker__label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
