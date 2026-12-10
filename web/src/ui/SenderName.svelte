<script lang="ts">
  import { on } from 'svelte/events'

  let {
    senderName,
    anchorEl = null,
    rowFocused = false,
    tabindex = -1,
    onactivate,
  }: {
    senderName: string
    anchorEl?: HTMLElement | null
    rowFocused?: boolean
    tabindex?: 0 | -1
    onactivate?: (opener: HTMLElement | null) => void
  } = $props()

  let triggerRef = $state<HTMLButtonElement | null>(null)

  let senderNameRef = $state<HTMLSpanElement | null>(null)
  let senderRevealRef = $state<HTMLSpanElement | null>(null)
  let senderTruncated = $state(false)
  let senderHovered = $state(false)
  let senderTapped = $state(false)
  let revealDismissed = $state(false)
  let senderHeaderInView = $state(true)
  let pointerDownSeen = false
  let wasRevealedOnDown = false
  let lastRevealMinHeight = 0

  const isDeactivatedSender = $derived(Boolean(senderName && senderName.endsWith('（無効）')))
  const senderBaseName = $derived(
    senderName && isDeactivatedSender ? senderName.slice(0, -'（無効）'.length) : (senderName ?? ''),
  )
  const senderRevealWanted = $derived(
    Boolean(senderName) && senderTruncated && !revealDismissed && (senderHovered || rowFocused || senderTapped),
  )
  const senderRevealVisible = $derived(senderRevealWanted && senderHeaderInView)

  function syncSenderTruncated(el: HTMLSpanElement | null = senderNameRef): boolean {
    const truncated = Boolean(el && el.scrollWidth > el.clientWidth)
    senderTruncated = truncated
    if (!truncated) {
      senderTapped = false
      revealDismissed = false
    }
    return truncated
  }

  function findScrollContainer(el: HTMLElement): HTMLElement | null {
    let cur = el.parentElement
    while (cur && cur !== document.documentElement) {
      const overflowY = getComputedStyle(cur).overflowY
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden' || overflowY === 'clip') {
        return cur
      }
      cur = cur.parentElement
    }
    return null
  }

  type ScrollportBounds = {
    top: number
    bottom: number
    left: number
    right: number
  }

  function getScrollportBounds(metaEl: HTMLElement): ScrollportBounds {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const scrollEl = findScrollContainer(metaEl)
    if (!scrollEl) {
      return { top: 0, bottom: vh, left: 0, right: vw }
    }
    const rect = scrollEl.getBoundingClientRect()
    const clientLeft = rect.left + scrollEl.clientLeft
    const clientTop = rect.top + scrollEl.clientTop
    const clientRight = clientLeft + scrollEl.clientWidth
    const clientBottom = clientTop + scrollEl.clientHeight
    return {
      top: Math.max(0, clientTop),
      bottom: Math.min(vh, clientBottom),
      left: Math.max(0, clientLeft),
      right: Math.min(vw, clientRight),
    }
  }

  function getRevealMinHeight(revealEl: HTMLElement): number {
    const style = getComputedStyle(revealEl)
    const paddingY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
    const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
    const parsedLineHeight = parseFloat(style.lineHeight)
    const lineHeight = Number.isFinite(parsedLineHeight) ? parsedLineHeight : (parseFloat(style.fontSize) || 0)
    return paddingY + borderY + lineHeight
  }

  function isHeaderInBounds(metaRect: DOMRect, bounds: ScrollportBounds, minHeight = 0): boolean {
    return (
      bounds.right > bounds.left &&
      bounds.bottom > bounds.top &&
      bounds.bottom - bounds.top >= minHeight &&
      metaRect.bottom > bounds.top &&
      metaRect.top < bounds.bottom &&
      metaRect.right > bounds.left &&
      metaRect.left < bounds.right
    )
  }

  function positionSenderReveal(metaEl: HTMLElement, revealEl: HTMLElement, bounds: ScrollportBounds) {
    const metaRect = metaEl.getBoundingClientRect()
    const availWidth = Math.max(0, bounds.right - bounds.left)
    const availHeight = Math.max(0, bounds.bottom - bounds.top)
    const gap = 4

    const maxWidth = Math.max(0, Math.min(metaRect.width, availWidth))
    revealEl.style.maxWidth = `${maxWidth}px`
    revealEl.style.maxHeight = `${availHeight}px`

    const revealRect = revealEl.getBoundingClientRect()
    const belowTop = metaRect.bottom + gap
    const aboveTop = metaRect.top - gap - revealRect.height

    let top: number
    if (belowTop >= bounds.top && belowTop + revealRect.height <= bounds.bottom) {
      top = belowTop
    } else if (aboveTop >= bounds.top && aboveTop + revealRect.height <= bounds.bottom) {
      top = aboveTop
    } else {
      const spaceAbove = Math.max(0, metaRect.top - bounds.top)
      const spaceBelow = Math.max(0, bounds.bottom - metaRect.bottom)
      const preferred = spaceAbove > spaceBelow ? aboveTop : belowTop
      const maxTop = Math.max(bounds.top, bounds.bottom - revealRect.height)
      top = Math.min(Math.max(preferred, bounds.top), maxTop)
    }

    const maxLeft = Math.max(bounds.left, bounds.right - revealRect.width)
    const left = Math.min(Math.max(metaRect.left, bounds.left), maxLeft)
    revealEl.style.top = `${top}px`
    revealEl.style.left = `${left}px`
  }

  function syncRevealPosition() {
    if (!senderRevealWanted) return
    const metaEl = anchorEl
    if (!metaEl) return
    const bounds = getScrollportBounds(metaEl)
    if (senderRevealRef) {
      lastRevealMinHeight = getRevealMinHeight(senderRevealRef)
    }
    const inView = isHeaderInBounds(metaEl.getBoundingClientRect(), bounds, lastRevealMinHeight)
    senderHeaderInView = inView
    if (inView && senderRevealRef) {
      positionSenderReveal(metaEl, senderRevealRef, bounds)
    }
  }

  $effect(() => {
    void senderName
    syncSenderTruncated(senderNameRef)
  })

  $effect(() => {
    const el = senderNameRef
    const metaEl = anchorEl
    if (!el || typeof ResizeObserver === 'undefined') return
    const scrollEl = metaEl ? findScrollContainer(metaEl) : null
    const observer = new ResizeObserver(() => {
      syncSenderTruncated(el)
      syncRevealPosition()
    })
    observer.observe(el)
    if (scrollEl && scrollEl !== el) {
      observer.observe(scrollEl)
    }
    return () => {
      observer.disconnect()
    }
  })

  $effect(() => {
    void senderName
    if (!senderRevealWanted) {
      senderHeaderInView = true
      lastRevealMinHeight = 0
      return
    }
    const metaEl = anchorEl
    if (!metaEl) return

    const initialBounds = getScrollportBounds(metaEl)
    senderHeaderInView = isHeaderInBounds(metaEl.getBoundingClientRect(), initialBounds, lastRevealMinHeight)

    const offResize = on(window, 'resize', syncRevealPosition)
    const offScroll = on(window, 'scroll', syncRevealPosition, { passive: true, capture: true })
    return () => {
      offResize()
      offScroll()
    }
  })

  $effect(() => {
    void senderName
    if (!senderRevealVisible) return
    const metaEl = anchorEl
    const revealEl = senderRevealRef
    if (!metaEl || !revealEl) return

    const bounds = getScrollportBounds(metaEl)
    lastRevealMinHeight = getRevealMinHeight(revealEl)
    if (!isHeaderInBounds(metaEl.getBoundingClientRect(), bounds, lastRevealMinHeight)) {
      senderHeaderInView = false
      return
    }

    if (typeof revealEl.showPopover === 'function') {
      try {
        revealEl.showPopover()
      } catch {
        // Already open or non-popover environment.
      }
    }
    positionSenderReveal(metaEl, revealEl, bounds)

    return () => {
      if (typeof revealEl.hidePopover === 'function') {
        try {
          revealEl.hidePopover()
        } catch {
          // Already closed or detached.
        }
      }
    }
  })

  export function handleRowFocus(): void {
    syncSenderTruncated()
    revealDismissed = false
  }

  export function handleRowBlur(): void {
    senderTapped = false
    revealDismissed = false
  }

  function handleSenderPointerEnter(e: PointerEvent) {
    if (e.pointerType === 'touch') return
    syncSenderTruncated()
    senderHovered = true
    revealDismissed = false
  }

  function handleSenderPointerLeave(e: PointerEvent) {
    if (e.pointerType === 'touch') return
    senderHovered = false
  }

  function handleSenderPointerDown() {
    syncSenderTruncated()
    pointerDownSeen = true
    wasRevealedOnDown = senderRevealVisible
  }

  function handleSenderClick(e: MouseEvent) {
    if (onactivate) {
      e.stopPropagation()
      senderTapped = false
      revealDismissed = true
      onactivate(triggerRef)
      return
    }
    const wasRevealed = pointerDownSeen ? wasRevealedOnDown : senderRevealVisible
    pointerDownSeen = false
    wasRevealedOnDown = false
    if (!syncSenderTruncated()) {
      return
    }
    e.stopPropagation()
    if (wasRevealed) {
      senderTapped = false
      revealDismissed = true
    } else {
      senderTapped = true
      revealDismissed = false
    }
  }
</script>

{#if onactivate}
  <button
    bind:this={triggerRef}
    type="button"
    class="ui-message-row__sender ui-message-row__sender--interactive"
    {tabindex}
    aria-haspopup="dialog"
    onpointerenter={handleSenderPointerEnter}
    onpointerleave={handleSenderPointerLeave}
    onpointerdown={handleSenderPointerDown}
    onclick={handleSenderClick}
  >{#if isDeactivatedSender}<span bind:this={senderNameRef} class="ui-message-row__sender-name">{senderBaseName}</span><span class="ui-message-row__sender-status">（無効）</span>{:else}<span bind:this={senderNameRef} class="ui-message-row__sender-name">{senderName}</span>{/if}</button>
{:else}
  <!-- Keyboard users reveal a truncated sender name via row focus (no extra tab stop per row; docs/ui.md §9, §10). -->
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <span
    class="ui-message-row__sender"
    onpointerenter={handleSenderPointerEnter}
    onpointerleave={handleSenderPointerLeave}
    onpointerdown={handleSenderPointerDown}
    onclick={handleSenderClick}
  >{#if isDeactivatedSender}<span bind:this={senderNameRef} class="ui-message-row__sender-name">{senderBaseName}</span><span class="ui-message-row__sender-status">（無効）</span>{:else}<span bind:this={senderNameRef} class="ui-message-row__sender-name">{senderName}</span>{/if}</span>
{/if}
{#if senderRevealVisible}
  <span
    bind:this={senderRevealRef}
    class="ui-message-row__sender-full"
    popover="manual"
    aria-hidden="true"
  >{senderName}</span>
{/if}

<style>
  .ui-message-row__sender {
    display: inline-flex;
    align-items: baseline;
    min-width: 0;
    font-size: var(--font-size-14);
    font-weight: var(--font-weight-semibold);
    color: var(--text);
  }

  .ui-message-row__sender--interactive {
    align-items: center;
    min-width: var(--touch-target);
    min-height: var(--touch-target);
    /* Keep the 44px/32px touch target without expanding the single-line meta row height (docs/ui.md §3, §8). */
    margin-block-start: min(0px, round(down, calc((1lh - var(--touch-target)) / 2), 1px));
    margin-block-end: min(0px, round(up, calc((1lh - var(--touch-target)) / 2), 1px));
    max-width: 100%;
    border: none;
    background: transparent;
    padding: 0;
    font-family: inherit;
    line-height: inherit;
    text-align: left;
    cursor: pointer;
    border-radius: var(--radius-8);
  }

  /* Positioned so the visible name paints, and is hit-tested, above a neighbouring trigger's extended target. */
  .ui-message-row__sender--interactive .ui-message-row__sender-name,
  .ui-message-row__sender--interactive .ui-message-row__sender-status {
    position: relative;
  }

  .ui-message-row__sender--interactive:hover {
    text-decoration: underline;
  }

  .ui-message-row__sender-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ui-message-row__sender-status {
    flex-shrink: 0;
    white-space: nowrap;
  }

  .ui-message-row__sender-full {
    position: fixed;
    inset: auto;
    margin: 0;
    box-sizing: border-box;
    max-width: calc(100vw - var(--space-16));
    padding: var(--space-4) var(--space-8);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-8);
    background-color: var(--surface);
    color: var(--text);
    font-size: var(--font-size-13);
    font-weight: var(--font-weight-semibold);
    line-height: var(--line-height-base);
    white-space: normal;
    overflow-wrap: anywhere;
    overflow: hidden;
    pointer-events: none;
  }
</style>
