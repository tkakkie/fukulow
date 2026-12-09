<script lang="ts">
  import { tick, untrack } from 'svelte'
  import {
    filterAndGroupPaletteItems,
    resolveActivePaletteItem,
    stepPaletteActiveId,
    type PaletteCommand,
    type PaletteItem,
  } from './command-palette'
  import { restoreFocusAfterDialogClose, stepDialogTab } from './dialog-focus'
  import { focusTarget, type FocusableTarget } from './focus-management'
  import type { KeymapPlatform } from './keymap'
  import { formatAriaLabelWithShortcut } from './keymap-format'
  import { isImeComposing, matchesShortcut } from './keymap-match'
  import Button from './ui/Button.svelte'

  const FOCUSABLE_SELECTOR =
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

  let {
    open = false,
    items = [],
    platform,
    returnFocusTarget = null,
    returnFocusFallback = null,
    onselect,
    onclose,
  }: {
    open?: boolean
    items?: readonly PaletteItem[]
    platform?: KeymapPlatform
    returnFocusTarget?: FocusableTarget | null
    returnFocusFallback?: FocusableTarget | null
    onselect?: (command: PaletteCommand) => void
    onclose?: () => void
  } = $props()

  const uid = $props.id()
  let dialogEl = $state<HTMLDialogElement | null>(null)
  let inputEl = $state<HTMLInputElement | null>(null)
  let query = $state('')
  let activeId = $state<string | null>(null)
  let wasOpen = false
  let openerEl: FocusableTarget | null = null
  let suppressRestoreOnClose = false

  const grouped = $derived(filterAndGroupPaletteItems(items, query))
  const activeItem = $derived(resolveActivePaletteItem(grouped.flat, activeId))
  const optionIdOf = (item: PaletteItem) => `${uid}-opt-${item.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  const activeOptionId = $derived(activeItem ? optionIdOf(activeItem) : undefined)
  const closeAriaLabel = $derived(formatAriaLabelWithShortcut('閉じる', 'close-layer', platform))

  function getFocusableControls(): HTMLElement[] {
    if (!dialogEl) return []
    return Array.from(dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  }

  $effect(() => {
    const el = dialogEl
    if (open && el) {
      if (!wasOpen) {
        wasOpen = true
        suppressRestoreOnClose = false
        query = ''
        activeId = untrack(() => filterAndGroupPaletteItems(items, '').flat[0]?.id ?? null)
        const active = typeof document !== 'undefined' ? document.activeElement : null
        openerEl =
          returnFocusTarget ??
          (active instanceof HTMLElement && active !== document.body && active !== document.documentElement
            ? active
            : null)
        if (!el.open) {
          el.showModal()
        }
        void tick().then(() => {
          if (!open || !dialogEl) return
          focusTarget(inputEl ?? dialogEl)
        })
      }
      return () => {
        if (el.open) {
          el.close()
        }
      }
    } else if (!open && wasOpen) {
      wasOpen = false
      const opener = openerEl
      openerEl = null
      const skipRestore = suppressRestoreOnClose
      suppressRestoreOnClose = false
      if (!skipRestore) {
        void tick().then(() => {
          const active = typeof document !== 'undefined' ? document.activeElement : null
          const focusReset =
            !active || active === document.body || ('isConnected' in active && active.isConnected === false)
          if (focusReset || (opener && (active as unknown) !== opener)) {
            restoreFocusAfterDialogClose(opener, returnFocusFallback)
          }
        })
      }
    }
  })

  $effect(() => {
    if (!open) return
    const nextId = activeItem?.id ?? null
    if (activeId !== nextId) {
      activeId = nextId
    }
  })

  $effect(() => {
    if (!open || !activeOptionId || !dialogEl) return
    const optionEl = dialogEl.querySelector<HTMLElement>(`#${CSS.escape(activeOptionId)}`)
    optionEl?.scrollIntoView({ block: 'nearest' })
  })

  function choose(item: PaletteItem) {
    suppressRestoreOnClose = true
    if (dialogEl?.open) {
      dialogEl.close()
    }
    onselect?.(item.command)
  }

  function handleDialogCancel(e: Event) {
    // Keep dialog open state controlled by Svelte so Escape during IME composition cannot close it natively.
    e.preventDefault()
  }

  function handleDialogKeydown(e: KeyboardEvent) {
    if (!open || e.defaultPrevented || isImeComposing(e)) return

    if (matchesShortcut('close-layer', e, 'any')) {
      e.preventDefault()
      e.stopPropagation()
      onclose?.()
      return
    }

    if (e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      e.stopPropagation()
      const active =
        typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null
      stepDialogTab(getFocusableControls(), active, e.shiftKey, dialogEl)
      return
    }

    if (e.key === 'ArrowDown' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      e.stopPropagation()
      activeId = stepPaletteActiveId(grouped.flat, activeItem?.id ?? null, 'next')
      return
    }

    if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      e.stopPropagation()
      activeId = stepPaletteActiveId(grouped.flat, activeItem?.id ?? null, 'prev')
      return
    }

    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      e.target === inputEl
    ) {
      e.preventDefault()
      e.stopPropagation()
      if (activeItem) {
        choose(activeItem)
      }
    }
  }

  function handleInput(e: Event & { currentTarget: HTMLInputElement }) {
    query = e.currentTarget.value
    activeId = filterAndGroupPaletteItems(items, query).flat[0]?.id ?? null
  }
</script>

{#if open}
  <dialog
    bind:this={dialogEl}
    class="palette"
    aria-modal="true"
    aria-label="コマンドパレット"
    oncancel={handleDialogCancel}
    onkeydown={handleDialogKeydown}
  >
    <div class="palette__header">
      <input
        bind:this={inputEl}
        class="palette__input"
        type="text"
        role="combobox"
        aria-label="チャンネル・トピック・操作を検索"
        aria-expanded="true"
        aria-controls={`${uid}-listbox`}
        aria-autocomplete="list"
        aria-activedescendant={activeOptionId}
        autocomplete="off"
        placeholder="チャンネル、トピック、操作を検索…"
        value={query}
        oninput={handleInput}
      />
      <Button variant="icon" ariaLabel={closeAriaLabel} onclick={() => onclose?.()}>×</Button>
    </div>

    <div id={`${uid}-listbox`} class="palette__listbox" role="listbox" aria-label="コマンドパレットの結果">
      {#if grouped.groups.length === 0}
        <p class="palette__empty">一致する項目がありません。</p>
      {:else}
        {#each grouped.groups as group (group.kind)}
          <div class="palette__group" role="group" aria-labelledby={`${uid}-group-${group.kind}`}>
            <div id={`${uid}-group-${group.kind}`} class="palette__group-title">
              {group.title}
            </div>
            {#each group.items as item (item.id)}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <div
                id={optionIdOf(item)}
                class="palette__option"
                role="option"
                tabindex="-1"
                aria-selected={activeItem?.id === item.id}
                onpointerdown={(e) => e.preventDefault()}
                onclick={() => choose(item)}
              >
                <span class="palette__option-main">
                  <span class="palette__option-label">{item.label}</span>
                  {#if item.detail}
                    <span class="palette__option-detail">{item.detail}</span>
                  {/if}
                </span>
                {#if item.shortcut}
                  <kbd class="palette__shortcut">{item.shortcut}</kbd>
                {/if}
              </div>
            {/each}
          </div>
        {/each}
      {/if}
    </div>
  </dialog>
{/if}

<style>
  .palette {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    margin: auto;
    width: calc(100% - 2 * var(--space-16));
    max-width: 34rem;
    max-height: calc(100vh - 2 * var(--space-24));
    max-height: calc(100dvh - 2 * var(--space-24));
    min-width: 0;
    padding: var(--space-16);
    background-color: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-16);
  }

  .palette::backdrop {
    background-color: transparent;
  }

  .palette__header {
    display: flex;
    align-items: center;
    gap: var(--space-8);
    flex-shrink: 0;
    min-width: 0;
  }

  .palette__input {
    flex: 1 1 auto;
    min-width: 0;
    min-height: var(--touch-target);
    padding: var(--space-8) var(--space-12);
    background-color: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-8);
    font-family: var(--font-sans);
    font-size: var(--font-size-15);
    line-height: var(--line-height-base);
  }

  .palette__input::placeholder {
    color: var(--muted);
  }

  .palette__listbox {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
  }

  .palette__group {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-width: 0;
  }

  .palette__group-title {
    padding: var(--space-4) var(--space-8);
    font-size: var(--font-size-12);
    font-weight: var(--font-weight-semibold);
    color: var(--muted);
  }

  .palette__option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    min-height: var(--touch-target);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius-8);
    background-color: transparent;
    color: var(--text);
    cursor: pointer;
    min-width: 0;
    transition: background-color var(--duration-fast) var(--ease-out);
  }

  .palette__option:hover {
    background-color: var(--hover);
  }

  .palette__option[aria-selected='true'] {
    background-color: var(--tint);
    color: var(--on-tint);
  }

  .palette__option-main {
    display: flex;
    align-items: baseline;
    gap: var(--space-8);
    min-width: 0;
    flex: 1 1 auto;
  }

  .palette__option-label {
    font-size: var(--font-size-14);
    font-weight: var(--font-weight-medium);
    overflow-wrap: anywhere;
  }

  .palette__option-detail {
    font-size: var(--font-size-12);
    color: var(--muted);
    overflow-wrap: anywhere;
  }

  .palette__option[aria-selected='true'] .palette__option-detail {
    color: var(--on-tint);
  }

  .palette__shortcut {
    flex-shrink: 0;
    padding: var(--space-4) var(--space-8);
    border-radius: var(--radius-8);
    background-color: var(--bg);
    color: var(--text2);
    border: 1px solid var(--border);
    font-family: var(--font-sans);
    font-size: var(--font-size-12);
    font-weight: var(--font-weight-medium);
  }

  .palette__empty {
    margin: 0;
    padding: var(--space-12) var(--space-8);
    font-size: var(--font-size-14);
    color: var(--text2);
  }
</style>
