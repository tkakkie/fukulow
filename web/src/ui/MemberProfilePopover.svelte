<script lang="ts">
  import { tick, untrack } from 'svelte'
  import { on } from 'svelte/events'
  import { shouldCloseOnEscape } from '../composer-keys'
  import { focusDialogOnOpen, restoreFocusAfterDialogClose } from '../dialog-focus'
  import type { FocusableTarget } from '../focus-management'
  import Button from './Button.svelte'
  import StatusBanner from './StatusBanner.svelte'

  const FOCUSABLE_SELECTOR =
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

  let {
    open = false,
    displayName = '',
    roleLabel = null,
    canOpenDm = false,
    canMention = false,
    dmBusy = false,
    dmError = null,
    anchorEl = null,
    openerEl = null,
    returnFocusFallback = null,
    onopendm,
    onmention,
    onclose,
  }: {
    open?: boolean
    displayName?: string
    roleLabel?: string | null
    canOpenDm?: boolean
    canMention?: boolean
    dmBusy?: boolean
    dmError?: string | null
    anchorEl?: HTMLElement | null
    openerEl?: FocusableTarget | null
    returnFocusFallback?: FocusableTarget | null
    onopendm?: () => void
    onmention?: () => void
    onclose: () => void
  } = $props()

  let dialogEl = $state<HTMLDialogElement | null>(null)
  let openEl: HTMLDialogElement | null = null
  let savedOpenerEl: FocusableTarget | null = null
  let restoreToOpenerOnClose = false

  function getFocusableControls(root: ParentNode | null = dialogEl): HTMLElement[] {
    if (!root) return []
    return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
  }

  function isFocusLost(): boolean {
    if (typeof document === 'undefined') return false
    const active = document.activeElement
    return !active || active.isConnected === false || active === document.body || active === document.documentElement
  }

  function positionPopover(anchor: HTMLElement | null, popover: HTMLDialogElement) {
    if (typeof window === 'undefined') return
    const vw = window.innerWidth || 1024
    const vh = window.innerHeight || 768
    const margin = 8
    const gap = 4
    const popRect = popover.getBoundingClientRect()
    if (!anchor || !anchor.isConnected) {
      const left = Math.max(margin, Math.round((vw - popRect.width) / 2))
      const top = Math.max(margin, Math.round((vh - popRect.height) / 3))
      popover.style.left = `${left}px`
      popover.style.top = `${top}px`
      return
    }
    const anchorRect = anchor.getBoundingClientRect()
    const belowTop = anchorRect.bottom + gap
    const aboveTop = anchorRect.top - gap - popRect.height
    let top: number
    if (belowTop >= margin && belowTop + popRect.height <= vh - margin) {
      top = belowTop
    } else if (aboveTop >= margin && aboveTop + popRect.height <= vh - margin) {
      top = aboveTop
    } else {
      const maxTop = Math.max(margin, vh - margin - popRect.height)
      top = Math.min(Math.max(belowTop, margin), maxTop)
    }
    const maxLeft = Math.max(margin, vw - margin - popRect.width)
    const left = Math.min(Math.max(anchorRect.left, margin), maxLeft)
    popover.style.top = `${top}px`
    popover.style.left = `${left}px`
  }

  function showNonModal(el: HTMLDialogElement) {
    if (el.open) return
    if (typeof el.show === 'function') {
      el.show()
    } else {
      el.open = true
    }
  }

  function closeOpenEl() {
    const el = openEl
    openEl = null
    if (el && el.open) {
      el.close()
    }
  }

  export function closeWithFocusReturn(): void {
    restoreToOpenerOnClose = true
    onclose()
  }

  $effect(() => {
    const currentlyOpen = open
    const el = dialogEl
    const anchor = anchorEl
    const opener = openerEl
    const fallback = returnFocusFallback
    untrack(() => {
      if (currentlyOpen && el) {
        savedOpenerEl = opener
        if (openEl !== el) {
          closeOpenEl()
          openEl = el
          restoreToOpenerOnClose = false
          showNonModal(el)
          positionPopover(anchor, el)
          void tick().then(() => {
            if (!open || !dialogEl || openEl !== dialogEl) return
            positionPopover(anchorEl, dialogEl)
            focusDialogOnOpen(getFocusableControls(), dialogEl)
          })
        } else {
          positionPopover(anchor, el)
        }
      } else if (!currentlyOpen && openEl) {
        const shouldRestoreOpener = restoreToOpenerOnClose
        const openerToRestore = savedOpenerEl
        savedOpenerEl = null
        restoreToOpenerOnClose = false
        closeOpenEl()
        void tick().then(() => {
          if (openEl) return
          if (shouldRestoreOpener) {
            restoreFocusAfterDialogClose(openerToRestore, fallback)
          } else if (isFocusLost()) {
            restoreFocusAfterDialogClose(null, fallback)
          }
        })
      }
    })
  })

  $effect(() => {
    if (!open || !dialogEl || typeof window === 'undefined' || typeof document === 'undefined') return
    const reposition = (e?: Event) => {
      if (e?.target === dialogEl) return
      if (dialogEl) positionPopover(anchorEl, dialogEl)
    }
    const handlePointerDown = (e: Event) => {
      const target = e.target as Node | null
      if (!target) return
      if (dialogEl?.contains(target)) return
      if (anchorEl?.contains(target)) return
      onclose()
    }
    const offResize = on(window, 'resize', reposition)
    const offScroll = on(window, 'scroll', reposition, { passive: true, capture: true })
    const offPointerDown = on(document, 'pointerdown', handlePointerDown, { capture: true })
    return () => {
      offResize()
      offScroll()
      offPointerDown()
    }
  })

  $effect(() => () => {
    closeOpenEl()
  })

  function handleDialogCancel(e: Event) {
    e.preventDefault()
  }

  function handleDialogKeydown(e: KeyboardEvent) {
    if (!open) return
    if (shouldCloseOnEscape(e)) {
      e.preventDefault()
      e.stopPropagation()
      closeWithFocusReturn()
    }
  }
</script>

{#if open}
  <dialog
    bind:this={dialogEl}
    class="ui-profile-popover"
    aria-label="メンバープロフィール"
    tabindex="-1"
    oncancel={handleDialogCancel}
    onkeydown={handleDialogKeydown}
  >
    <header class="ui-profile-popover__header">
      <div class="ui-profile-popover__identity">
        <h2 class="ui-profile-popover__name">{displayName}</h2>
        {#if roleLabel}
          <p class="ui-profile-popover__role">{roleLabel}</p>
        {/if}
      </div>
      <Button
        variant="icon"
        ariaLabel="プロフィールを閉じる(Esc)"
        onclick={closeWithFocusReturn}
      >
        ×
      </Button>
    </header>

    {#if dmError}
      <StatusBanner tone="danger" role="alert" message={dmError} />
    {/if}

    {#if canOpenDm || canMention}
      <div class="ui-profile-popover__actions">
        {#if canOpenDm && onopendm}
          <Button variant="secondary" disabled={dmBusy} onclick={onopendm}>
            ダイレクトメッセージを開く
          </Button>
        {/if}
        {#if canMention && onmention}
          <Button variant="secondary" onclick={onmention}>
            メンションする
          </Button>
        {/if}
      </div>
    {/if}
  </dialog>
{/if}

<style>
  .ui-profile-popover {
    position: fixed;
    inset: auto;
    margin: 0;
    z-index: 40;
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    width: max-content;
    min-width: min(14rem, calc(100vw - 2 * var(--space-8)));
    max-width: min(18rem, calc(100vw - 2 * var(--space-8)));
    max-height: calc(100vh - 2 * var(--space-8));
    max-height: calc(100dvh - 2 * var(--space-8));
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: var(--space-12);
    background-color: var(--surface);
    color: var(--text);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-12);
  }

  .ui-profile-popover__header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-8);
    min-width: 0;
    flex-shrink: 0;
  }

  .ui-profile-popover__identity {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-width: 0;
  }

  .ui-profile-popover__name {
    margin: 0;
    font-size: var(--font-size-15);
    font-weight: var(--font-weight-semibold);
    color: var(--text);
    overflow-wrap: anywhere;
  }

  .ui-profile-popover__role {
    margin: 0;
    font-size: var(--font-size-13);
    color: var(--text2);
  }

  .ui-profile-popover__actions {
    display: flex;
    flex-direction: column;
    gap: var(--space-8);
    min-width: 0;
    flex-shrink: 0;
  }
</style>
