<script lang="ts">
  import type { ReactionEmoji } from '../api'
  import { reactionEmojiLabel } from '../reaction-emoji'
  import type { DisplayReaction } from '../reactions'

  let {
    reactions = [],
    writesEnabled = false,
    addDisabled = false,
    removeDisabled = false,
    tabindex = -1,
    error = null,
    onopenreactors,
    ontoggle,
    onopenpicker,
  }: {
    reactions?: readonly DisplayReaction[]
    writesEnabled?: boolean
    addDisabled?: boolean
    removeDisabled?: boolean
    tabindex?: 0 | -1
    error?: string | null
    onopenreactors?: (emoji: ReactionEmoji, opener?: HTMLElement | null) => void
    ontoggle?: (emoji: ReactionEmoji) => void
    onopenpicker?: (opener?: HTMLElement | null) => void
  } = $props()

  const showPickerTrigger = $derived(writesEnabled && !addDisabled && Boolean(onopenpicker))
  const hasContent = $derived(reactions.length > 0 || showPickerTrigger || Boolean(error))
</script>

{#if hasContent}
  <div class="ui-reaction-bar" role="group" aria-label="リアクション">
    {#each reactions as item (item.emoji)}
      {@const label = reactionEmojiLabel(item.emoji)}
      {#if writesEnabled}
        {@const chipDisabled = item.reactedByMe ? removeDisabled : addDisabled}
        <span class="ui-reaction-chip-group">
          <button
            type="button"
            class="ui-reaction-chip ui-reaction-chip--toggle"
            {tabindex}
            disabled={chipDisabled}
            aria-pressed={item.reactedByMe}
            aria-label={`${label} ${item.count}件、リアクションを${item.reactedByMe ? '取り消す' : '追加する'}`}
            onclick={() => { if (!chipDisabled) ontoggle?.(item.emoji) }}
          >
            <span class="ui-reaction-chip__emoji" aria-hidden="true">{item.emoji}</span>
            <span class="ui-reaction-chip__count">{item.count}</span>
          </button>
          {#if onopenreactors}
            <button
              type="button"
              class="ui-reaction-chip__members"
              {tabindex}
              aria-label={`${label}にリアクションしたメンバーを表示`}
              onclick={(e) => onopenreactors(item.emoji, e.currentTarget)}
            >
              <span aria-hidden="true">›</span>
            </button>
          {/if}
        </span>
      {:else}
        <button
          type="button"
          class="ui-reaction-chip"
          {tabindex}
          aria-current={item.reactedByMe ? 'true' : undefined}
          aria-label={`${label} ${item.count}件${item.reactedByMe ? '（リアクション済み）' : ''}、リアクションしたメンバーを表示`}
          onclick={(e) => onopenreactors?.(item.emoji, e.currentTarget)}
        >
          <span class="ui-reaction-chip__emoji" aria-hidden="true">{item.emoji}</span>
          <span class="ui-reaction-chip__count">{item.count}</span>
        </button>
      {/if}
    {/each}

    {#if showPickerTrigger}
      <button
        type="button"
        class="ui-reaction-add"
        {tabindex}
        aria-label="リアクションを追加"
        onclick={(e) => onopenpicker?.(e.currentTarget)}
      >
        <span aria-hidden="true">+</span>
      </button>
    {/if}

    {#if error}
      <small role="alert" class="ui-reaction-bar__error">{error}</small>
    {/if}
  </div>
{/if}

<style>
  .ui-reaction-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-4);
    min-width: 0;
  }

  .ui-reaction-chip-group {
    display: inline-flex;
    align-items: stretch;
    gap: var(--space-4);
    min-width: 0;
  }

  .ui-reaction-chip,
  .ui-reaction-chip__members,
  .ui-reaction-add {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-4);
    min-height: var(--touch-target);
    min-width: var(--touch-target);
    padding: var(--space-4) var(--space-8);
    background-color: var(--bg);
    color: var(--text2);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-10);
    font-family: var(--font-sans);
    font-size: var(--font-size-12);
    font-weight: var(--font-weight-medium);
    line-height: var(--line-height-base);
    cursor: pointer;
    transition: background-color var(--duration-fast) var(--ease-out);
  }

  .ui-reaction-chip__members {
    padding-inline: var(--space-4);
  }

  .ui-reaction-chip:hover:not(:disabled),
  .ui-reaction-chip__members:hover:not(:disabled),
  .ui-reaction-add:hover:not(:disabled) {
    background-color: var(--hover);
    color: var(--text);
  }

  .ui-reaction-chip:disabled,
  .ui-reaction-chip__members:disabled,
  .ui-reaction-add:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .ui-reaction-chip[aria-current='true'],
  .ui-reaction-chip[aria-pressed='true'] {
    background-color: var(--tint);
    color: var(--on-tint);
    border-color: var(--primary);
  }

  .ui-reaction-chip:focus-visible,
  .ui-reaction-chip__members:focus-visible,
  .ui-reaction-add:focus-visible {
    outline: var(--focus-ring);
    outline-offset: var(--focus-offset);
  }

  .ui-reaction-chip__emoji {
    font-size: var(--font-size-14);
    line-height: 1;
  }

  .ui-reaction-chip__count {
    font-variant-numeric: tabular-nums;
  }

  .ui-reaction-bar__error {
    flex-basis: 100%;
    font-size: var(--font-size-12);
    font-weight: var(--font-weight-medium);
    color: var(--danger);
    overflow-wrap: anywhere;
  }
</style>
