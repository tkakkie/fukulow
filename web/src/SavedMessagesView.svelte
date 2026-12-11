<script module lang="ts">
  const savedTimeFormatter = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })

  function formatSavedTime(iso: string): string {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    const local = new Date(0)
    local.setUTCFullYear(d.getFullYear(), d.getMonth(), d.getDate())
    local.setUTCHours(d.getHours(), d.getMinutes(), d.getSeconds())
    return Number.isNaN(local.getTime()) ? d.toLocaleString('ja-JP') : savedTimeFormatter.format(local)
  }
</script>

<script lang="ts">
  import { tick } from 'svelte'
  import { SvelteMap } from 'svelte/reactivity'
  import type { SavedMessage } from './api'
  import { isImeComposing } from './composer-keys'
  import type { MentionName } from './mentions'
  import type { NavigationTarget } from './navigation-url'
  import {
    formatUnavailableCountNotice,
    SAVED_EMPTY_MESSAGE,
    type SavedMessagesState,
  } from './saved-messages'
  import Button from './ui/Button.svelte'
  import Chip from './ui/Chip.svelte'
  import Dialog from './ui/Dialog.svelte'
  import EmptyState from './ui/EmptyState.svelte'
  import MessageBody from './ui/MessageBody.svelte'
  import SenderName from './ui/SenderName.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  let {
    savedState,
    headingRef = null,
    resolveContext,
    resolveSender,
    resolveMentionName,
    onopenitem,
    onunsave,
    onloadmore,
    onretry,
    onclearunavailable,
    onnavigate,
  }: {
    savedState: SavedMessagesState
    headingRef?: HTMLElement | null
    resolveContext: (item: SavedMessage) => string
    resolveSender: (senderId: string) => string
    resolveMentionName?: MentionName
    onopenitem: (item: SavedMessage) => void
    onunsave: (channelId: string, messageId: string) => void
    onloadmore: () => void
    onretry: () => void
    onclearunavailable: () => void
    onnavigate?: (target: NavigationTarget) => void
  } = $props()

  let activeItemId = $state<string | null>(null)
  let focusedItemId = $state<string | null>(null)
  let confirmClearOpen = $state(false)
  let clearBtnRef = $state<HTMLButtonElement | null>(null)
  const itemRefs = new Map<string, HTMLElement>()
  const metaRefs = new SvelteMap<string, HTMLElement>()
  const senderRefs = new Map<string, SenderName>()
  let pendingFocusAfterUnsave: {
    removedId: string
    nextId: string | null
    prevId: string | null
  } | null = null

  const rovingId = $derived.by(() => {
    if (savedState.items.length === 0) return null
    if (activeItemId && savedState.items.some((it) => it.message.id === activeItemId)) {
      return activeItemId
    }
    return savedState.items[0]!.message.id
  })

  function registerItem(node: HTMLElement, id: string) {
    itemRefs.set(id, node)
    return {
      update(nextId: string) {
        if (nextId !== id) {
          itemRefs.delete(id)
          id = nextId
          itemRefs.set(id, node)
        }
      },
      destroy() {
        if (itemRefs.get(id) === node) itemRefs.delete(id)
      },
    }
  }

  function registerMeta(node: HTMLElement, id: string) {
    metaRefs.set(id, node)
    return {
      update(nextId: string) {
        if (nextId !== id) {
          metaRefs.delete(id)
          id = nextId
          metaRefs.set(id, node)
        }
      },
      destroy() {
        if (metaRefs.get(id) === node) metaRefs.delete(id)
      },
    }
  }

  $effect(() => {
    const ids = savedState.items.map((it) => it.message.id)
    const pending = pendingFocusAfterUnsave
    if (!pending) return
    if (ids.includes(pending.removedId)) return
    pendingFocusAfterUnsave = null
    const targetId =
      (pending.nextId && ids.includes(pending.nextId) ? pending.nextId : null) ??
      (pending.prevId && ids.includes(pending.prevId) ? pending.prevId : null) ??
      ids[0] ??
      null
    if (targetId) activeItemId = targetId
    void tick().then(() => {
      if (targetId) {
        const el = itemRefs.get(targetId)
        if (el) {
          el.focus()
          return
        }
      }
      headingRef?.focus()
    })
  })

  function handleItemKeydown(e: KeyboardEvent, index: number, item: SavedMessage) {
    if (e.target !== e.currentTarget) return
    if (e.defaultPrevented || isImeComposing(e)) return
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const next = savedState.items[Math.min(savedState.items.length - 1, index + 1)]
      if (next) {
        activeItemId = next.message.id
        itemRefs.get(next.message.id)?.focus()
      }
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      const prev = savedState.items[Math.max(0, index - 1)]
      if (prev) {
        activeItemId = prev.message.id
        itemRefs.get(prev.message.id)?.focus()
      }
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      const first = savedState.items[0]
      if (first) {
        activeItemId = first.message.id
        itemRefs.get(first.message.id)?.focus()
      }
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      const last = savedState.items[savedState.items.length - 1]
      if (last) {
        activeItemId = last.message.id
        itemRefs.get(last.message.id)?.focus()
      }
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      onopenitem(item)
    }
  }

  function handleUnsave(index: number, item: SavedMessage) {
    pendingFocusAfterUnsave = {
      removedId: item.message.id,
      nextId: savedState.items[index + 1]?.message.id ?? null,
      prevId: savedState.items[index - 1]?.message.id ?? null,
    }
    onunsave(item.message.channel_id, item.message.id)
  }

  function handleConfirmClearUnavailable() {
    confirmClearOpen = false
    onclearunavailable()
  }
</script>

<section class="saved-view" aria-label="保存済みメッセージ">
  {#if savedState.clearUnavailableNotice}
    <div data-testid="saved-clear-notice">
      <StatusBanner tone="info" message={savedState.clearUnavailableNotice} />
    </div>
  {/if}

  {#if savedState.clearUnavailableError}
    <StatusBanner tone="danger" role="alert" message={savedState.clearUnavailableError} />
  {/if}

  {#if savedState.actionError}
    <StatusBanner tone="danger" role="alert" message={savedState.actionError.message} />
  {/if}

  {#if savedState.unavailableCount > 0}
    <div class="saved-view__unavailable" data-testid="saved-unavailable-notice">
      <StatusBanner tone="info" message={formatUnavailableCountNotice(savedState.unavailableCount)} />
      <div class="saved-view__unavailable-action">
        <Button
          bind:buttonRef={clearBtnRef}
          variant="secondary"
          disabled={savedState.clearingUnavailable}
          onclick={() => { confirmClearOpen = true }}
        >
          表示できない保存をまとめて解除
        </Button>
      </div>
    </div>
  {/if}

  {#if savedState.loadError}
    <StatusBanner
      tone="danger"
      role="alert"
      message={savedState.loadError.message}
      actionLabel={savedState.loadError.retryable ? '再試行' : undefined}
      onaction={savedState.loadError.retryable ? onretry : undefined}
    />
  {/if}

  {#if savedState.status === 'loading' && savedState.items.length === 0}
    <Skeleton rows={4} label="保存済みメッセージを読み込み中" />
  {:else if savedState.items.length === 0 && !savedState.loadError}
    <EmptyState title={SAVED_EMPTY_MESSAGE} />
  {:else if savedState.items.length > 0}
    <ol class="saved-view__list" aria-label="保存済みメッセージ一覧">
      {#each savedState.items as item, index (item.message.id)}
        {@const isRoving = rovingId === item.message.id}
        {@const itemTabindex = isRoving ? 0 : -1}
        {@const pending = savedState.pendingIds.has(item.message.id)}
        <li class="saved-view__item" data-saved-message-id={item.message.id}>
          <!-- Roving-tabindex saved Message card (docs/ui.md §5, §6, §9). -->
          <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
          <article
            class="saved-item"
            use:registerItem={item.message.id}
            tabindex={itemTabindex}
            onfocus={(e) => {
              activeItemId = item.message.id
              if (e.target === e.currentTarget) {
                focusedItemId = item.message.id
                senderRefs.get(item.message.id)?.handleRowFocus()
              }
            }}
            onblur={(e) => {
              if (e.target === e.currentTarget) {
                if (focusedItemId === item.message.id) focusedItemId = null
                senderRefs.get(item.message.id)?.handleRowBlur()
              }
            }}
            onkeydown={(e) => handleItemKeydown(e, index, item)}
          >
            <header class="saved-item__header">
              <div class="saved-item__context-row">
                <span class="saved-item__context">{resolveContext(item)}</span>
                {#if item.message.reply_root_id}
                  <Chip>返信のつながり</Chip>
                {/if}
              </div>
              <div class="saved-item__meta" use:registerMeta={item.message.id}>
                <SenderName
                  bind:this={() => senderRefs.get(item.message.id), (inst) => {
                    if (inst) senderRefs.set(item.message.id, inst)
                    else senderRefs.delete(item.message.id)
                  }}
                  senderName={resolveSender(item.message.sender)}
                  anchorEl={metaRefs.get(item.message.id) ?? null}
                  rowFocused={focusedItemId === item.message.id}
                />
                <time class="saved-item__time" datetime={item.message.created_at}>
                  {formatSavedTime(item.message.created_at)}
                </time>
                {#if item.message.edited_at && !item.message.deleted}
                  <span class="saved-item__edited">(編集済み)</span>
                {/if}
              </div>
            </header>

            <div class="saved-item__body">
              <MessageBody
                body={item.message.body ?? ''}
                bodyId={`saved-${item.message.id}`}
                mentions={item.message.mentions}
                {resolveMentionName}
                linkTabindex={itemTabindex}
                {onnavigate}
              />
            </div>

            <footer class="saved-item__actions">
              <Button
                variant="quiet"
                tabindex={itemTabindex}
                onclick={() => onopenitem(item)}
              >
                メッセージを開く
              </Button>
              <Button
                variant="quiet"
                tabindex={itemTabindex}
                ariaPressed={true}
                disabled={pending}
                onclick={() => handleUnsave(index, item)}
              >
                保存を解除
              </Button>
            </footer>
          </article>
        </li>
      {/each}
    </ol>

    {#if savedState.loadMoreError}
      <StatusBanner
        tone="danger"
        role="alert"
        message={savedState.loadMoreError.message}
        actionLabel={savedState.loadMoreError.retryable ? '再試行' : undefined}
        onaction={savedState.loadMoreError.retryable
          ? (savedState.loadMoreError.invalidCursor ? onretry : onloadmore)
          : undefined}
      />
    {/if}

    {#if savedState.status === 'loading-more'}
      <Skeleton rows={2} label="さらに保存済みメッセージを読み込み中" />
    {/if}

    {#if savedState.nextCursor !== null}
      <div class="saved-view__more">
        <Button
          variant="secondary"
          disabled={savedState.status === 'loading-more'}
          onclick={onloadmore}
        >
          さらに読み込む
        </Button>
      </div>
    {/if}
  {/if}
</section>

<Dialog
  open={confirmClearOpen}
  busy={savedState.clearingUnavailable}
  title="表示できない保存をまとめて解除"
  description="削除されたメッセージや閲覧できなくなったメッセージの保存をまとめて解除します。この操作は取り消せません。"
  confirmLabel="解除する"
  cancelLabel="キャンセル"
  returnFocusFallback={clearBtnRef ?? headingRef}
  onconfirm={handleConfirmClearUnavailable}
  oncancel={() => { confirmClearOpen = false }}
/>

<style>
  .saved-view {
    display: flex;
    flex-direction: column;
    gap: var(--space-12);
    height: 100%;
    min-height: 0;
    min-width: 0;
    overflow-y: auto;
    padding: var(--space-12) var(--space-16) var(--space-24);
  }

  .saved-view__unavailable {
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  .saved-view__unavailable-action {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-8);
  }

  .saved-view__list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  .saved-view__item {
    min-width: 0;
  }

  .saved-item {
    display: grid;
    gap: var(--space-8);
    padding: var(--space-12);
    border: 1px solid var(--border);
    border-radius: var(--radius-12);
    background-color: var(--bg);
    color: var(--text);
    min-width: 0;
    transition: background-color var(--duration-fast) var(--ease-out);
  }

  .saved-item:hover {
    background-color: var(--hover);
  }

  .saved-item__header {
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }

  .saved-item__context-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
    min-width: 0;
  }

  .saved-item__context {
    font-size: var(--font-size-13);
    font-weight: var(--font-weight-semibold);
    color: var(--text2);
    overflow-wrap: anywhere;
  }

  .saved-item__meta {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--space-8);
    min-width: 0;
  }

  .saved-item__time,
  .saved-item__edited {
    flex-shrink: 0;
    white-space: nowrap;
    font-size: var(--font-size-12);
    color: var(--muted);
  }

  .saved-item__body {
    min-width: 0;
    font-size: var(--font-size-15);
    line-height: var(--line-height-message);
  }

  .saved-item__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-8);
  }

  .saved-view__more {
    display: flex;
    justify-content: center;
    padding-top: var(--space-4);
  }
</style>
