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
  import { shouldOpenRepliesFromRowKey } from '../composer-keys'
  import Button from './Button.svelte'
  import MessageBody from './MessageBody.svelte'
  import ReactionBar from './ReactionBar.svelte'
  import SenderName from './SenderName.svelte'
  import type { Message, ReactionEmoji } from '../api'
  import type { MentionName } from '../mentions'
  import type { DisplayReaction } from '../reactions'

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
    reactions = [],
    reactionWritesEnabled = false,
    reactionAddDisabled = false,
    reactionRemoveDisabled = false,
    reactionError = null,
    focusable = false,
    rovingTabindex = -1,
    rowRef = $bindable(null),
    onretry,
    onrestore,
    ondiscard,
    onopenreplies,
    onopenreactors,
    ontogglereaction,
    onopenreactionpicker,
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
    reactions?: readonly DisplayReaction[]
    reactionWritesEnabled?: boolean
    reactionAddDisabled?: boolean
    reactionRemoveDisabled?: boolean
    reactionError?: string | null
    focusable?: boolean
    rovingTabindex?: 0 | -1
    rowRef?: HTMLElement | null
    onretry?: () => void
    onrestore?: () => void
    ondiscard?: () => void
    onopenreplies?: (opener?: HTMLElement | null) => void
    onopenreactors?: (emoji: ReactionEmoji, opener?: HTMLElement | null) => void
    ontogglereaction?: (emoji: ReactionEmoji) => void
    onopenreactionpicker?: (opener?: HTMLElement | null) => void
    onrowfocus?: () => void
    onrowkeydown?: (e: KeyboardEvent) => void
  } = $props()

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
  let senderRef = $state<{ handleRowFocus(): void; handleRowBlur(): void } | null>(null)
  let rowFocused = $state(false)

  const isRowFocusable = $derived(!pendingStatus && (focusable || Boolean(onopenreplies)))
  const linkTabindex = $derived<0 | -1>(
    Boolean(pendingStatus) || (isRowFocusable && rovingTabindex === 0) ? 0 : -1,
  )

  const formattedTime = $derived(
    createdAt ? formatMessageTime(createdAt) : '',
  )

  function handleFocus(e: FocusEvent) {
    if (!isRowFocusable || e.target !== e.currentTarget) return
    senderRef?.handleRowFocus()
    rowFocused = true
    onrowfocus?.()
  }

  function handleBlur(e: FocusEvent) {
    if (!isRowFocusable || e.target !== e.currentTarget) return
    rowFocused = false
    senderRef?.handleRowBlur()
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
        <SenderName bind:this={senderRef} {senderName} anchorEl={metaRef} {rowFocused} />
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

  {#if !pendingStatus}
    <ReactionBar
      {reactions}
      writesEnabled={reactionWritesEnabled}
      addDisabled={reactionAddDisabled}
      removeDisabled={reactionRemoveDisabled}
      tabindex={linkTabindex}
      error={reactionError}
      {onopenreactors}
      ontoggle={ontogglereaction}
      onopenpicker={onopenreactionpicker}
    />
  {/if}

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
