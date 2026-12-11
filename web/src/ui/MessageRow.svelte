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
  import { tick } from 'svelte'
  import {
    shouldCopyLinkFromRowKey,
    shouldDeleteFromRowKey,
    shouldEditFromRowKey,
    shouldOpenRepliesFromRowKey,
    shouldQuoteFromRowKey,
    shouldToggleSaveFromRowKey,
  } from '../composer-keys'
  import type { NavigationTarget } from '../navigation-url'
  import Button from './Button.svelte'
  import MessageBody from './MessageBody.svelte'
  import MessageEditForm from './MessageEditForm.svelte'
  import ReactionBar from './ReactionBar.svelte'
  import SenderName from './SenderName.svelte'
  import type { Message, ReactionEmoji } from '../api'
  import type { EditConflictState } from '../message-edit'
  import type { MentionName } from '../mentions'
  import type { DisplayReaction } from '../reactions'

  let {
    body,
    bodyId,
    mentions = [],
    resolveMentionName,
    selfId = '',
    createdAt,
    editedAt = null,
    deletedPlaceholder = false,
    senderId,
    senderName,
    mentioned = false,
    searchMatch = false,
    highlighted = false,
    editing = false,
    editDraft = '',
    editBusy = false,
    editError = null,
    editConflict = null,
    editSaveBlocked = false,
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
    saved = false,
    saveDisabled = false,
    focusable = false,
    rovingTabindex = -1,
    rowRef = $bindable(null),
    onretry,
    onrestore,
    ondiscard,
    onopenreplies,
    onquote,
    oncopylink,
    ontogglesave,
    onnavigate,
    onopenprofile,
    onopenreactors,
    ontogglereaction,
    onopenreactionpicker,
    onedit,
    oneditinput,
    oneditsave,
    oneditcancel,
    ondelete,
    onrowfocus,
    onrowkeydown,
  }: {
    body: string
    bodyId: string
    mentions?: Message['mentions']
    resolveMentionName?: MentionName
    selfId?: string
    createdAt?: string
    editedAt?: string | null
    deletedPlaceholder?: boolean
    senderId?: string
    senderName?: string
    mentioned?: boolean
    searchMatch?: boolean
    highlighted?: boolean
    editing?: boolean
    editDraft?: string
    editBusy?: boolean
    editError?: string | null
    editConflict?: EditConflictState | null
    editSaveBlocked?: boolean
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
    saved?: boolean
    saveDisabled?: boolean
    focusable?: boolean
    rovingTabindex?: 0 | -1
    rowRef?: HTMLElement | null
    onretry?: () => void
    onrestore?: () => void
    ondiscard?: () => void
    onopenreplies?: (opener?: HTMLElement | null) => void
    onquote?: () => void
    oncopylink?: (opener?: HTMLElement | null) => void
    ontogglesave?: () => void
    onnavigate?: (target: NavigationTarget) => void
    onopenprofile?: (memberId: string, fallbackName: string | undefined, opener: HTMLElement | null) => void
    onopenreactors?: (emoji: ReactionEmoji, opener?: HTMLElement | null) => void
    ontogglereaction?: (emoji: ReactionEmoji) => void
    onopenreactionpicker?: (opener?: HTMLElement | null) => void
    onedit?: () => void
    oneditinput?: (value: string) => void
    oneditsave?: () => void
    oneditcancel?: () => void
    ondelete?: (opener?: HTMLElement | null) => void
    onrowfocus?: () => void
    onrowkeydown?: (e: KeyboardEvent) => void
  } = $props()

  function failureReason(code: string | undefined): string {
    switch (code) {
      case 'channel_archived': return 'このチャンネルはアーカイブされているため、送信できません。'
      case 'dm_peer_deactivated': return 'このメンバーは無効化されています。履歴は引き続き閲覧できます。'
      case 'dm_peer_access_lapsed': return 'このダイレクトメッセージには現在送信できません。'
      case 'message_deleted': return '返信先のメッセージは削除されました。'
      default: return '送信できませんでした。内容を確認してください。'
    }
  }

  let replyBtnRef = $state<HTMLButtonElement | null>(null)
  let copyLinkBtnRef = $state<HTMLButtonElement | null>(null)
  let deleteBtnRef = $state<HTMLButtonElement | null>(null)
  let metaRef = $state<HTMLElement | null>(null)
  let senderRef = $state<{ handleRowFocus(): void; handleRowBlur(): void } | null>(null)
  let rowFocused = $state(false)

  const isRowFocusable = $derived(!pendingStatus && !deletedPlaceholder && (focusable || Boolean(onopenreplies)))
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

  // Focusing a tabbable control inside the active roving row (e.g. Shift+Tab from the Composer
  // into リンクをコピー) must pin activeRowId before focus-scroll mounts more virtual rows.
  function handleFocusIn(e: FocusEvent) {
    if (!isRowFocusable || e.target === e.currentTarget || rovingTabindex !== 0) return
    onrowfocus?.()
  }

  function handleBlur(e: FocusEvent) {
    if (!isRowFocusable || e.target !== e.currentTarget) return
    rowFocused = false
    senderRef?.handleRowBlur()
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!isRowFocusable || e.target !== e.currentTarget) return
    if (editing) return
    if (onopenreplies && shouldOpenRepliesFromRowKey(e)) {
      e.preventDefault()
      onopenreplies(rowRef)
      return
    }
    if (oncopylink && shouldCopyLinkFromRowKey(e)) {
      e.preventDefault()
      oncopylink(rowRef)
      return
    }
    if (onquote && shouldQuoteFromRowKey(e)) {
      e.preventDefault()
      onquote()
      return
    }
    if (ontogglesave && !saveDisabled && shouldToggleSaveFromRowKey(e)) {
      e.preventDefault()
      ontogglesave()
      return
    }
    if (onedit && shouldEditFromRowKey(e, true)) {
      e.preventDefault()
      onedit()
      return
    }
    if (ondelete && shouldDeleteFromRowKey(e, true)) {
      e.preventDefault()
      ondelete(rowRef)
      return
    }
    onrowkeydown?.(e)
  }

  function handleEditCancel() {
    oneditcancel?.()
    void tick().then(() => rowRef?.focus())
  }
</script>

<!-- Message rows are roving-tabindex `<article>` elements with row keyboard navigation (docs/ui.md §5, §6, §9). -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<article
  bind:this={rowRef}
  class="ui-message-row"
  class:ui-message-row--deleted={deletedPlaceholder}
  class:ui-message-row--mentioned={!deletedPlaceholder && (mentioned || (!pendingStatus && (mentions ?? []).some(target => target.member_id === selfId)))}
  class:ui-message-row--search-match={!deletedPlaceholder && searchMatch}
  class:ui-message-row--sending={pendingStatus === 'sending'}
  class:ui-message-row--failed={pendingStatus === 'failed'}
  aria-current={!deletedPlaceholder && highlighted ? 'true' : undefined}
  tabindex={isRowFocusable ? rovingTabindex : -1}
  data-focusable={isRowFocusable ? 'true' : undefined}
  onfocus={isRowFocusable ? handleFocus : undefined}
  onfocusin={isRowFocusable ? handleFocusIn : undefined}
  onblur={isRowFocusable ? handleBlur : undefined}
  onkeydown={isRowFocusable ? handleKeydown : undefined}
>
  {#if deletedPlaceholder}
    <p class="ui-message-row__deleted">このメッセージは削除されました</p>
  {:else}
    {#if senderName || createdAt}
      <header bind:this={metaRef} class="ui-message-row__meta">
        {#if senderName}
          <SenderName
            bind:this={senderRef}
            {senderName}
            anchorEl={metaRef}
            {rowFocused}
            tabindex={linkTabindex}
            onactivate={!pendingStatus && !deletedPlaceholder && onopenprofile && senderId
              ? (opener) => onopenprofile(senderId, senderName, opener)
              : undefined}
          />
        {/if}
        {#if createdAt}
          <time class="ui-message-row__time" datetime={createdAt}>{formattedTime}</time>
        {/if}
        {#if !pendingStatus && editedAt}
          <span class="ui-message-row__edited">(編集済み)</span>
        {/if}
        {#if searchMatch}
          <span class="ui-message-row__badge">検索結果</span>
        {/if}
      </header>
    {/if}

    <div class="ui-message-row__content">
      {#if editing && oneditinput && oneditsave && oneditcancel}
        <MessageEditForm
          value={editDraft}
          busy={editBusy}
          error={editError}
          conflict={editConflict}
          saveBlocked={editSaveBlocked}
          oninput={oneditinput}
          onsave={oneditsave}
          oncancel={handleEditCancel}
        />
      {:else}
        <MessageBody
          {body}
          {bodyId}
          {mentions}
          {resolveMentionName}
          pending={Boolean(pendingStatus)}
          {linkTabindex}
          {onnavigate}
          onopenprofile={!pendingStatus && !deletedPlaceholder && onopenprofile
            ? (memberId, fallbackName, opener) => onopenprofile(memberId, fallbackName, opener)
            : undefined}
        />
      {/if}
    </div>

    {#if !pendingStatus && !editing}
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
    {:else if !editing && (onopenreplies || onquote || oncopylink || ontogglesave || onedit || ondelete)}
      <footer class="ui-message-row__footer">
        {#if onopenreplies}
          <Button
            variant="quiet"
            tabindex={-1}
            bind:buttonRef={replyBtnRef}
            onclick={() => onopenreplies(replyBtnRef)}
          >
            {replyCount !== null && replyCount > 0 ? `返信 ${replyCount}件›` : '返信'}
          </Button>
        {/if}
        {#if onquote || oncopylink || ontogglesave || onedit || ondelete}
          <div class="ui-message-row__actions">
            {#if onquote}
              <Button variant="quiet" tabindex={linkTabindex} onclick={onquote}>引用</Button>
            {/if}
            {#if oncopylink}
              <Button
                variant="quiet"
                tabindex={linkTabindex}
                bind:buttonRef={copyLinkBtnRef}
                onclick={() => oncopylink(copyLinkBtnRef)}
              >
                リンクをコピー
              </Button>
            {/if}
            {#if ontogglesave}
              <Button
                variant="quiet"
                tabindex={linkTabindex}
                ariaPressed={saved}
                disabled={saveDisabled}
                onclick={ontogglesave}
              >
                {saved ? '保存を解除' : '保存'}
              </Button>
            {/if}
            {#if onedit}
              <Button variant="quiet" tabindex={linkTabindex} onclick={onedit}>編集</Button>
            {/if}
            {#if ondelete}
              <Button
                variant="quiet"
                tabindex={linkTabindex}
                bind:buttonRef={deleteBtnRef}
                onclick={() => ondelete(deleteBtnRef)}
              >
                削除
              </Button>
            {/if}
          </div>
        {/if}
      </footer>
    {/if}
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

  .ui-message-row[aria-current='true'] {
    background-color: var(--tint);
    color: var(--on-tint);
  }

  .ui-message-row[aria-current='true']:hover {
    background-color: var(--tint);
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

  .ui-message-row__time,
  .ui-message-row__edited {
    flex-shrink: 0;
    white-space: nowrap;
    font-size: var(--font-size-12);
    color: var(--muted);
  }

  .ui-message-row--deleted:hover {
    background-color: transparent;
  }

  .ui-message-row__deleted {
    margin: 0;
    font-size: var(--font-size-14);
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
