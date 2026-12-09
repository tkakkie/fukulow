<script module lang="ts">
  const openModalStack: HTMLDialogElement[] = []

  function pushOpenModal(el: HTMLDialogElement) {
    removeOpenModal(el)
    openModalStack.push(el)
  }

  function removeOpenModal(el: HTMLDialogElement | null) {
    if (!el) return
    const idx = openModalStack.indexOf(el)
    if (idx !== -1) openModalStack.splice(idx, 1)
  }

  function getTopOpenModal(): HTMLDialogElement | null {
    for (let i = openModalStack.length - 1; i >= 0; i--) {
      const el = openModalStack[i]
      if (el.isConnected && el.open) return el
    }
    return null
  }
</script>

<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte'
  import { isImeComposing, shouldCloseOnEscape } from '../composer-keys'
  import {
    focusDialogOnOpen,
    restoreFocusAfterDialogClose,
    stepDialogTab,
  } from '../dialog-focus'
  import type { FocusableTarget } from '../focus-management'
  import Button from './Button.svelte'

  const FOCUSABLE_SELECTOR =
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

  const NON_TEXT_INPUT_TYPES = new Set([
    'button',
    'checkbox',
    'color',
    'file',
    'hidden',
    'image',
    'radio',
    'range',
    'reset',
    'submit',
  ])

  function isTextInputTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement) || target.tagName !== 'INPUT') return false
    const type = (target.getAttribute('type') ?? 'text').toLowerCase()
    return !NON_TEXT_INPUT_TYPES.has(type)
  }

  let {
    open = false,
    busy = false,
    allowCancelWhileBusy = false,
    confirmDisabled = false,
    form = false,
    title,
    description,
    confirmLabel,
    cancelLabel = 'キャンセル',
    scrollableBodyLabel,
    returnFocusFallback = null,
    onconfirm,
    oncancel,
    children,
  }: {
    open?: boolean
    busy?: boolean
    allowCancelWhileBusy?: boolean
    confirmDisabled?: boolean
    form?: boolean
    title: string
    description?: string
    confirmLabel?: string
    cancelLabel?: string
    scrollableBodyLabel?: string
    returnFocusFallback?: FocusableTarget | null
    onconfirm?: () => void
    oncancel?: () => void
    children?: Snippet
  } = $props()

  let dialogEl = $state<HTMLDialogElement | null>(null)
  let openEl: HTMLDialogElement | null = null
  let openerEl: FocusableTarget | null = null
  let pendingRestore: { opener: FocusableTarget | null } | null = null
  let unmounted = false
  let savedFallback: FocusableTarget | null = null

  function getFocusableControls(root: ParentNode | null = dialogEl): HTMLElement[] {
    if (!root) return []
    return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  }

  function isFocusLost(): boolean {
    if (typeof document === 'undefined') return false
    const active = document.activeElement
    return !active || active.isConnected === false || active === document.body || active === document.documentElement
  }

  function focusFirstAvailable(candidates: readonly (HTMLElement | null)[]): boolean {
    for (const el of candidates) {
      if (!el || !el.isConnected) continue
      if ('disabled' in el && (el as HTMLButtonElement).disabled) continue
      el.focus()
      if (document.activeElement === el) return true
    }
    return false
  }

  function closeOpenEl(): HTMLDialogElement | null {
    const el = openEl
    openEl = null
    if (el) {
      if (el.open) el.close()
      removeOpenModal(el)
    }
    return el
  }

  $effect(() => {
    const currentlyOpen = open
    const el = dialogEl
    untrack(() => {
      if (currentlyOpen && el) {
        if (!openEl) {
          openEl = el
          const active = typeof document !== 'undefined' ? document.activeElement : null
          const capturedOpener =
            active instanceof HTMLElement && active !== document.body && active !== document.documentElement
              ? active
              : null
          openerEl = capturedOpener ?? pendingRestore?.opener ?? null
          pendingRestore = null
          if (!el.open) {
            el.showModal()
          }
          pushOpenModal(el)
          void tick().then(() => {
            if (!open || !dialogEl) return
            focusDialogOnOpen(getFocusableControls(), dialogEl)
          })
        }
      } else if (!currentlyOpen && openEl) {
        closeOpenEl()
        const opener = openerEl
        openerEl = null
        const restore = { opener }
        pendingRestore = restore
        void tick().then(() => {
          if (openEl || pendingRestore !== restore) return
          pendingRestore = null
          if (isFocusLost()) {
            const fallback = unmounted ? savedFallback : returnFocusFallback
            restoreFocusAfterDialogClose(opener, fallback)
          }
        })
      }
    })
  })

  $effect(() => {
    savedFallback = returnFocusFallback
  })

  // Close the native dialog only if the component unmounts while open; never on effect re-runs.
  $effect(() => () => {
    unmounted = true
    const closedEl = closeOpenEl()
    const opener = openerEl
    openerEl = null
    if (!closedEl) return
    void tick().then(() => {
      if (!isFocusLost()) return
      const lowerModal = getTopOpenModal()
      if (!lowerModal) return
      const openerInLower = opener instanceof HTMLElement && lowerModal.contains(opener) ? opener : null
      focusFirstAvailable([openerInLower, ...getFocusableControls(lowerModal), lowerModal])
    })
  })

  function handleDialogCancel(e: Event) {
    // Keep dialog open state controlled by Svelte so Escape during IME composition or busy cannot close it natively.
    e.preventDefault()
  }

  function handleDialogKeydown(e: KeyboardEvent) {
    if (!open) return
    if (shouldCloseOnEscape(e)) {
      e.preventDefault()
      e.stopPropagation()
      if (!busy || allowCancelWhileBusy) oncancel?.()
      return
    }
    if (e.key === 'Tab' && !isImeComposing(e) && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault()
      e.stopPropagation()
      const active = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
      stepDialogTab(getFocusableControls(), active, e.shiftKey, dialogEl)
      return
    }
    if (form && e.key === 'Enter') {
      if (isImeComposing(e)) {
        e.preventDefault()
        return
      }
      if ((e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) && isTextInputTarget(e.target)) {
        e.preventDefault()
      }
    }
  }

  function handleFormSubmit(e: SubmitEvent) {
    e.preventDefault()
    if (!open || busy || confirmDisabled) return
    onconfirm?.()
  }
</script>

{#snippet dialogContent()}
  {#if children}
    {#if scrollableBodyLabel}
      <!-- Scrollable dialog body needs a named tab stop so keyboard-only users can scroll at short viewports / 200% zoom. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="ui-dialog__body"
        role="region"
        aria-label={scrollableBodyLabel}
        tabindex="0"
      >
        {@render children()}
      </div>
    {:else}
      <div class="ui-dialog__body">
        {@render children()}
      </div>
    {/if}
  {/if}
  {#if onconfirm || oncancel}
    <footer class="ui-dialog__actions">
      {#if oncancel}
        <Button variant="secondary" disabled={busy && !allowCancelWhileBusy} onclick={oncancel}>{cancelLabel}</Button>
      {/if}
      {#if onconfirm && confirmLabel}
        {#if form}
          <Button variant="primary" type="submit" disabled={busy || confirmDisabled}>{confirmLabel}</Button>
        {:else}
          <Button variant="primary" disabled={busy || confirmDisabled} onclick={onconfirm}>{confirmLabel}</Button>
        {/if}
      {/if}
    </footer>
  {/if}
{/snippet}

{#if open}
  <dialog
    bind:this={dialogEl}
    class="ui-dialog"
    aria-modal="true"
    aria-label={title}
    oncancel={handleDialogCancel}
    onkeydown={handleDialogKeydown}
  >
    <header class="ui-dialog__header">
      <h2 class="ui-dialog__title">{title}</h2>
    </header>
    {#if description}
      <p class="ui-dialog__description">{description}</p>
    {/if}
    {#if form}
      <form class="ui-dialog__form" onsubmit={handleFormSubmit}>
        {@render dialogContent()}
      </form>
    {:else}
      {@render dialogContent()}
    {/if}
  </dialog>
{/if}

<style>
  .ui-dialog {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    margin: auto;
    width: calc(100% - 2 * var(--space-16));
    max-width: 24rem;
    max-height: calc(100vh - 2 * var(--space-16));
    max-height: calc(100dvh - 2 * var(--space-16));
    min-width: 0;
    padding: var(--space-16) var(--space-24);
    background-color: var(--surface);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: var(--radius-16);
  }

  .ui-dialog::backdrop {
    background-color: transparent;
  }

  .ui-dialog__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    flex-shrink: 0;
    min-width: 0;
  }

  .ui-dialog__title {
    margin: 0;
    font-size: var(--font-size-17);
    font-weight: var(--font-weight-semibold);
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .ui-dialog__description {
    margin: 0;
    flex-shrink: 0;
    font-size: var(--font-size-14);
    color: var(--text2);
    overflow-wrap: anywhere;
  }

  .ui-dialog__form {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }

  .ui-dialog__body {
    min-width: 0;
    min-height: 0;
    flex: 1 1 auto;
    overflow-y: auto;
    padding: var(--space-4);
    margin: calc(-1 * var(--space-4));
    border-radius: var(--radius-8);
  }

  .ui-dialog__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-8);
    flex-shrink: 0;
  }
</style>
