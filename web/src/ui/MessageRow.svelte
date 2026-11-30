<script module lang="ts">
  // One formatter for every row. It formats in UTC the instant whose UTC fields equal the
  // current local fields, so the output follows a time-zone change without a new formatter.
  const messageTimeFormatter = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })

  function formatMessageTime(createdAt: string): string {
    const d = new Date(createdAt)
    if (Number.isNaN(d.getTime())) return 'Invalid Date'
    const local = new Date(0)
    local.setUTCFullYear(d.getFullYear(), d.getMonth(), d.getDate())
    local.setUTCHours(d.getHours(), d.getMinutes(), d.getSeconds())
    // Local wall time can fall outside the Date range at its very edges.
    return Number.isNaN(local.getTime()) ? d.toLocaleString('ja-JP') : messageTimeFormatter.format(local)
  }
</script>

<script lang="ts">
  import { on } from 'svelte/events'
  import { navigationIntentAction } from '../intent-prefetch.svelte'
  import type { IntentTarget, ReplyIntentAnchor } from '../intent-prefetch.svelte'
  import { shouldOpenRepliesFromRowKey } from '../composer-keys'
  import Button from './Button.svelte'
  import MessageBody from './MessageBody.svelte'
  import type { Message } from '../api'
  import type { MentionName } from '../mentions'

  let {
    body,
    mentions = [],
    resolveMentionName,
    selfId = '',
    createdAt,
    senderName,
    mentioned = false,
    searchMatch = false,
    pendingStatus,
    retryable = false,
    targetUnavailable = false,
    failureCode,
    replyCount = 0,
    focusable = false,
    rovingTabindex = -1,
    rowRef = $bindable(null),
    onretry,
    onrestore,
    ondiscard,
    replyIntentAnchor,
    onopenreplies,
    onrowfocus,
    onrowkeydown,
  }: {
    body: string
    mentions?: Message['mentions']
    resolveMentionName?: MentionName
    selfId?: string
    createdAt?: string
    senderName?: string
    mentioned?: boolean
    searchMatch?: boolean
    pendingStatus?: 'sending' | 'throttled' | 'failed'
    retryable?: boolean
    targetUnavailable?: boolean
    failureCode?: string
    replyCount?: number | null
    focusable?: boolean
    rovingTabindex?: 0 | -1
    rowRef?: HTMLElement | null
    onretry?: () => void
    onrestore?: () => void
    ondiscard?: () => void
    replyIntentAnchor?: ReplyIntentAnchor
    onopenreplies?: (opener?: HTMLElement | null) => void
    onrowfocus?: () => void
    onrowkeydown?: (e: KeyboardEvent) => void
  } = $props()
  const replyFocusIntent = navigationIntentAction(true)
  const replyIntent = $derived<IntentTarget | undefined>(onopenreplies && replyIntentAnchor
    ? { kind: 'reply', anchor: replyIntentAnchor } : undefined)

  function failureReason(code: string | undefined): string {
    switch (code) {
      case 'channel_archived': return 'このチャンネルはアーカイブされているため、送信できません。'
      case 'dm_peer_deactivated': return 'このメンバーは無効化されています。履歴は引き続き閲覧できます。'
      case 'dm_peer_access_lapsed': return 'このダイレクトメッセージには現在送信できません。'
      default: return '送信できませんでした。内容を確認してください。'
    }
  }

  let replyBtnRef = $state<HTMLButtonElement | null>(null)
  let metaRef = $state<HTMLElement | null>(null)
  let senderNameRef = $state<HTMLSpanElement | null>(null)
  let senderRevealRef = $state<HTMLSpanElement | null>(null)
  let senderTruncated = $state(false)
  let senderHovered = $state(false)
  let rowFocused = $state(false)
  let senderTapped = $state(false)
  let revealDismissed = $state(false)
  let senderHeaderInView = $state(true)
  let pointerDownSeen = false
  let wasRevealedOnDown = false
  let lastRevealMinHeight = 0

  const isRowFocusable = $derived(!pendingStatus && (focusable || Boolean(onopenreplies)))
  const linkTabindex = $derived<0 | -1>(
    Boolean(pendingStatus) || (isRowFocusable && rovingTabindex === 0) ? 0 : -1,
  )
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
    const metaEl = metaRef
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
    const metaEl = metaRef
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
    const metaEl = metaRef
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
    const metaEl = metaRef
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

  const formattedTime = $derived(
    createdAt ? formatMessageTime(createdAt) : '',
  )

  function handleFocus(e: FocusEvent) {
    if (!isRowFocusable || e.target !== e.currentTarget) return
    syncSenderTruncated()
    rowFocused = true
    revealDismissed = false
    onrowfocus?.()
  }

  function handleBlur(e: FocusEvent) {
    if (!isRowFocusable || e.target !== e.currentTarget) return
    rowFocused = false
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

  function handleKeydown(e: KeyboardEvent) {
    if (!isRowFocusable || e.target !== e.currentTarget) return
    if (onopenreplies && shouldOpenRepliesFromRowKey(e)) {
      e.preventDefault()
      onopenreplies(rowRef)
      return
    }
    onrowkeydown?.(e)
  }
</script>

<!-- Message rows are roving-tabindex `<article>` elements with row keyboard navigation (docs/ui.md §5, §6, §9). -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<article
  use:replyFocusIntent={replyCount !== null && replyCount > 0 ? replyIntent : undefined}
  bind:this={rowRef}
  class="ui-message-row"
  class:ui-message-row--mentioned={mentioned || (!pendingStatus && (mentions ?? []).some(target => target.member_id === selfId))}
  class:ui-message-row--search-match={searchMatch}
  class:ui-message-row--sending={pendingStatus === 'sending'}
  class:ui-message-row--failed={pendingStatus === 'failed'}
  tabindex={isRowFocusable ? rovingTabindex : -1}
  data-focusable={isRowFocusable ? 'true' : undefined}
  onfocus={isRowFocusable ? handleFocus : undefined}
  onblur={isRowFocusable ? handleBlur : undefined}
  onkeydown={isRowFocusable ? handleKeydown : undefined}
>
  {#if senderName || createdAt}
    <header bind:this={metaRef} class="ui-message-row__meta">
      {#if senderName}
        <!-- Keyboard users reveal a truncated sender name via row focus (no extra tab stop per row; docs/ui.md §9, §10). -->
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <span
          class="ui-message-row__sender"
          onpointerenter={handleSenderPointerEnter}
          onpointerleave={handleSenderPointerLeave}
          onpointerdown={handleSenderPointerDown}
          onclick={handleSenderClick}
        >{#if isDeactivatedSender}<span bind:this={senderNameRef} class="ui-message-row__sender-name">{senderBaseName}</span><span class="ui-message-row__sender-status">（無効）</span>{:else}<span bind:this={senderNameRef} class="ui-message-row__sender-name">{senderName}</span>{/if}</span>
        {#if senderRevealVisible}
          <span
            bind:this={senderRevealRef}
            class="ui-message-row__sender-full"
            popover="manual"
            aria-hidden="true"
          >{senderName}</span>
        {/if}
      {/if}
      {#if createdAt}
        <time class="ui-message-row__time" datetime={createdAt}>{formattedTime}</time>
      {/if}
      {#if searchMatch}
        <span class="ui-message-row__badge">検索結果</span>
      {/if}
    </header>
  {/if}

  <div class="ui-message-row__content">
    <MessageBody {body} {mentions} {resolveMentionName} pending={Boolean(pendingStatus)} {linkTabindex} />
  </div>

  {#if pendingStatus === 'sending'}
    <footer class="ui-message-row__footer">
      <small class="ui-message-row__sending">送信中…</small>
    </footer>
  {:else if pendingStatus === 'throttled'}
    <footer class="ui-message-row__footer">
      <small class="ui-message-row__sending">送信が混み合っています。しばらくしてから自動で再送します。</small>
      {#if ondiscard}
        <Button variant="secondary" onclick={ondiscard}>破棄</Button>
      {/if}
    </footer>
  {:else if pendingStatus === 'failed'}
    <footer class="ui-message-row__footer ui-message-row__footer--failed">
      {#if targetUnavailable}
        <div class="ui-message-row__actions">
          {#if ondiscard}
            <Button variant="secondary" onclick={ondiscard}>破棄</Button>
          {/if}
        </div>
      {:else if retryable}
        <small role="alert" class="ui-message-row__error">送信を確認できませんでした。</small>
        <div class="ui-message-row__actions">
          {#if onretry}
            <Button variant="primary" onclick={onretry}>再送する</Button>
          {/if}
          {#if ondiscard}
            <Button variant="secondary" onclick={ondiscard}>破棄</Button>
          {/if}
        </div>
      {:else}
        <small role="alert" class="ui-message-row__error">{failureReason(failureCode)}</small>
        <div class="ui-message-row__actions">
          {#if onrestore}
            <Button variant="primary" onclick={onrestore}>編集して送り直す</Button>
          {/if}
          {#if ondiscard}
            <Button variant="secondary" onclick={ondiscard}>破棄</Button>
          {/if}
        </div>
      {/if}
    </footer>
  {:else if onopenreplies}
    <footer class="ui-message-row__footer">
      <Button
        variant="quiet"
        tabindex={-1}
        intentTarget={replyIntent}
        bind:buttonRef={replyBtnRef}
        onclick={() => onopenreplies(replyBtnRef)}
      >
        {replyCount !== null && replyCount > 0 ? `返信 ${replyCount}件›` : '返信'}
      </Button>
    </footer>
  {/if}
</article>

<style>
  .ui-message-row {
    display: grid;
    gap: var(--space-4);
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius-10);
    background-color: transparent;
    color: var(--text);
    min-width: 0;
    transition: background-color var(--duration-fast) var(--ease-out);
  }

  .ui-message-row:hover {
    background-color: var(--hover);
  }

  .ui-message-row--mentioned {
    background-color: var(--mention);
    color: var(--on-mention);
  }

  .ui-message-row--mentioned:hover {
    background-color: var(--mention);
  }

  .ui-message-row--search-match {
    box-shadow: inset 0 0 0 2px var(--focus);
  }

  .ui-message-row--failed {
    background-color: var(--danger-bg);
    border: 1px solid var(--danger);
  }

  .ui-message-row--failed:hover {
    background-color: var(--danger-bg);
  }

  .ui-message-row__meta {
    display: flex;
    flex-wrap: nowrap;
    align-items: baseline;
    gap: var(--space-8);
    min-width: 0;
  }

  .ui-message-row__sender {
    display: inline-flex;
    align-items: baseline;
    min-width: 0;
    font-size: var(--font-size-14);
    font-weight: var(--font-weight-semibold);
    color: var(--text);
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

  .ui-message-row__time {
    flex-shrink: 0;
    white-space: nowrap;
    font-size: var(--font-size-12);
    color: var(--muted);
  }

  .ui-message-row__badge {
    flex-shrink: 0;
    white-space: nowrap;
  }

  .ui-message-row__content {
    min-width: 0;
    font-size: var(--font-size-15);
    line-height: var(--line-height-message);
  }

  .ui-message-row__footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-8);
    min-width: 0;
  }

  .ui-message-row__sending {
    font-size: var(--font-size-12);
    color: var(--text2);
  }

  .ui-message-row__error {
    font-size: var(--font-size-13);
    font-weight: var(--font-weight-medium);
    color: var(--danger);
    overflow-wrap: anywhere;
  }

  .ui-message-row__actions {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
  }
</style>
