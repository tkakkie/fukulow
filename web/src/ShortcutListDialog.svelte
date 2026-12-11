<script lang="ts">
  import type { FocusableTarget } from './focus-management'
  import type { KeymapPlatform } from './keymap'
  import { formatShortcut, getShortcutGroups } from './keymap-format'
  import { messageWritesEnabled as defaultMessageWritesEnabled } from './message-writes'
  import Dialog from './ui/Dialog.svelte'

  let {
    open = false,
    platform,
    messageWritesEnabled = defaultMessageWritesEnabled,
    returnFocusFallback = null,
    onclose,
  }: {
    open?: boolean
    platform?: KeymapPlatform
    messageWritesEnabled?: boolean
    returnFocusFallback?: FocusableTarget | null
    onclose?: () => void
  } = $props()

  const groups = $derived(getShortcutGroups(platform, { messageWritesEnabled }))
  const paletteShortcut = $derived(formatShortcut('open-palette', platform))
</script>

<Dialog
  {open}
  title="キーボードショートカット"
  cancelLabel="閉じる"
  scrollableBodyLabel="キーボードショートカット一覧"
  {returnFocusFallback}
  oncancel={onclose}
>
  <div class="shortcut-list">
    {#each groups as group (group.category)}
      <section class="shortcut-list__section" aria-labelledby={`shortcut-group-${group.category}`}>
        <h3 id={`shortcut-group-${group.category}`} class="shortcut-list__heading">{group.title}</h3>
        <dl class="shortcut-list__items">
          {#each group.items as item (item.id)}
            <div class="shortcut-list__row">
              <dt class="shortcut-list__desc">
                <span class="shortcut-list__label">{item.label}</span>
                <span class="shortcut-list__where">{item.where}</span>
              </dt>
              <dd class="shortcut-list__keys">
                {#if item.keys}
                  <kbd class="shortcut-list__kbd">{item.keys}</kbd>
                {:else}
                  <span class="shortcut-list__palette-only">コマンドパレット（{paletteShortcut}）</span>
                {/if}
              </dd>
            </div>
          {/each}
        </dl>
      </section>
    {/each}
  </div>
</Dialog>

<style>
  .shortcut-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-16);
    min-width: 0;
  }

  .shortcut-list__section {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    min-width: 0;
  }

  .shortcut-list__heading {
    margin: 0;
    font-size: var(--font-size-13);
    font-weight: var(--font-weight-semibold);
    color: var(--muted);
  }

  .shortcut-list__items {
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    min-width: 0;
  }

  .shortcut-list__row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-12);
    min-width: 0;
  }

  .shortcut-list__desc {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-width: 0;
  }

  .shortcut-list__label {
    font-size: var(--font-size-14);
    font-weight: var(--font-weight-medium);
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .shortcut-list__where {
    font-size: var(--font-size-12);
    color: var(--text2);
    overflow-wrap: anywhere;
  }

  .shortcut-list__keys {
    margin: 0;
    flex-shrink: 0;
  }

  .shortcut-list__kbd {
    display: inline-block;
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-8);
    background-color: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    font-family: var(--font-sans);
    font-size: var(--font-size-12);
    font-weight: var(--font-weight-medium);
  }

  .shortcut-list__palette-only {
    font-size: var(--font-size-12);
    color: var(--muted);
  }
</style>
