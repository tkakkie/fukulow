<script lang="ts">
  import { tick } from 'svelte'
  import { focusTarget, type FocusableTarget } from './focus-management'
  import type { MoveDestination, MoveResult } from './move-chain'
  import {
    createReplyMoveController,
    type MoveRetryState,
    type MoveTopicItem,
  } from './reply-move-dialog'
  import type { TopicsAdapter } from './topics.svelte'
  import Button from './ui/Button.svelte'
  import Dialog from './ui/Dialog.svelte'
  import Input from './ui/Input.svelte'
  import Skeleton from './ui/Skeleton.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  // Displays the Move-to-Topic dialog for a Reply chain, owning its inputs and dialog-only state.
  let {
    moveKey,
    topics = null,
    targetUnavailable = false,
    isCurrentAnchor = false,
    chainVersionReady = false,
    chainLoading = false,
    chainReadFailed = false,
    chainLoadError,
    effectiveTopicId = null,
    returnFocusFallback = null,
    busy = $bindable(false),
    onmove,
    onreloadchain,
    onmoved,
  }: {
    moveKey: string
    topics?: TopicsAdapter | null
    targetUnavailable?: boolean
    isCurrentAnchor?: boolean
    chainVersionReady?: boolean
    chainLoading?: boolean
    chainReadFailed?: boolean
    chainLoadError: string
    effectiveTopicId?: string | null
    returnFocusFallback?: FocusableTarget | null
    busy?: boolean
    onmove: (destination: MoveDestination) => Promise<MoveResult>
    onreloadchain: () => Promise<boolean>
    onmoved?: (message: string) => void
  } = $props()

  const tState = $derived(topics ? topics.state : null)
  const orderedTopics = $derived(tState ? [...tState.topics].reverse() : [])

  let dialogOpen = $state(false)
  let moveSelectRef = $state<HTMLSelectElement | null>(null)
  let moveTopicNameRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let moveNewRadioRef = $state<HTMLInputElement | null>(null)
  let moveMode = $state<'existing' | 'new'>('new')
  let moveTopic = $state.raw<MoveTopicItem | null>(null)
  let moveTopicName = $state('')
  let moveError = $state<string | null>(null)
  let moveRetry = $state<MoveRetryState | null>(null)
  let moveRefreshFailed = $state(false)

  const moveTopicId = $derived(moveTopic?.topicId ?? '')
  const moveListSettled = $derived(
    tState !== null && tState.list.asOfSeq !== undefined && !tState.list.loading && !tState.list.error,
  )
  const moveDestination: MoveDestination = $derived(
    moveMode === 'existing' ? { topicId: moveTopicId } : { topicName: moveTopicName },
  )
  const displayedMoveRetry = $derived(
    moveRetry &&
      moveRetry.destination.topicId === moveDestination.topicId &&
      moveRetry.destination.topicName === moveDestination.topicName
      ? moveRetry
      : null,
  )
  const selectableTopics = $derived(
    orderedTopics.filter((t) => !(tState && !tState.unavailable && tState.topic(t.topicId).notFound)),
  )
  const moveSelectedInList = $derived(
    moveTopicId !== '' && selectableTopics.some((t) => t.topicId === moveTopicId),
  )
  const moveListComplete = $derived(
    moveListSettled && tState !== null && !tState.unavailable && !tState.list.hasMore,
  )
  const moveTopicGone = $derived(
    moveMode === 'existing' &&
      moveTopic !== null &&
      ((moveListComplete && !moveSelectedInList) ||
        Boolean(tState && !tState.unavailable && tState.topic(moveTopic.topicId).notFound)),
  )
  const moveDestinationUnavailable = $derived(moveTopicGone && displayedMoveRetry === null)
  const moveOptions = $derived(
    moveMode === 'existing' && moveTopic && !moveSelectedInList && !moveDestinationUnavailable
      ? [...selectableTopics, moveTopic]
      : selectableTopics,
  )
  const canMoveChain = $derived(
    !targetUnavailable && isCurrentAnchor && (chainVersionReady || displayedMoveRetry !== null),
  )
  const canReloadMoveChain = $derived(!busy && chainReadFailed)
  const moveSubmitDisabled = $derived(
    busy ||
      !canMoveChain ||
      (moveMode === 'existing' ? moveTopicId === '' || moveDestinationUnavailable : moveTopicName === ''),
  )

  function focusStableMoveDialogControl(): boolean {
    return (
      (moveMode === 'existing' && focusTarget(moveSelectRef)) ||
      (moveMode === 'new' && focusTarget(moveTopicNameRef)) ||
      focusTarget(moveSelectRef) ||
      focusTarget(moveTopicNameRef) ||
      focusTarget(moveNewRadioRef)
    )
  }

  const controller = createReplyMoveController({
    getOpen: () => dialogOpen,
    setOpen: (v) => {
      dialogOpen = v
    },
    getBusy: () => busy,
    setBusy: (v) => {
      busy = v
    },
    setMode: (v) => {
      moveMode = v
    },
    setTopic: (v) => {
      moveTopic = v
    },
    setTopicName: (v) => {
      moveTopicName = v
    },
    setError: (v) => {
      moveError = v
    },
    setRetry: (v) => {
      moveRetry = v
    },
    getRefreshFailed: () => moveRefreshFailed,
    setRefreshFailed: (v) => {
      moveRefreshFailed = v
    },
    getDestination: () => moveDestination,
    getDisplayedRetry: () => displayedMoveRetry,
    getSubmitDisabled: () => moveSubmitDisabled,
    getTargetUnavailable: () => targetUnavailable,
    getChainLoading: () => chainLoading,
    getHasChainVersion: () => chainVersionReady,
    getEffectiveTopicId: () => effectiveTopicId,
    getSelectableTopics: () => selectableTopics,
    getTopics: () => topics,
    getTopicsState: () => tState,
    executeMove: (destination) => onmove(destination),
    reloadChain: () => onreloadchain(),
    onMoved: (message) => onmoved?.(message),
    focusStableControl: focusStableMoveDialogControl,
    afterUpdate: tick,
  })

  export function open(): boolean {
    return controller.open()
  }

  let lastMoveKey = ''
  $effect(() => {
    const key = moveKey
    if (key !== lastMoveKey) {
      lastMoveKey = key
      controller.reset()
    }
  })

  $effect(() => {
    controller.ensureTopicsLoaded()
  })

  $effect(() => {
    if (!dialogOpen || moveMode !== 'existing' || !moveTopic) return
    const current = orderedTopics.find((t) => t.topicId === moveTopic!.topicId)
    if (current) {
      moveTopic = current
    }
  })

  $effect(() => {
    if (moveRetry && !displayedMoveRetry) moveRetry = null
  })
</script>

<Dialog
  open={dialogOpen}
  {busy}
  title="トピックに移動"
  description="この返信のつながり全体を移動先のトピックに移します。"
  cancelLabel="キャンセル"
  {returnFocusFallback}
  oncancel={controller.close}
>
  <form
    class="reply-panel__move-form"
    onsubmit={(e) => {
      e.preventDefault()
      void controller.submit()
    }}
  >
    {#if !canMoveChain && !chainReadFailed && !targetUnavailable}
      <p class="reply-panel__move-status">返信のつながりを読み込んでいます…</p>
    {/if}
    {#if topics && tState && tState.list.asOfSeq === undefined && tState.list.error && !targetUnavailable && !tState.unavailable}
      <StatusBanner
        tone="danger"
        role="alert"
        message="トピックを読み込めませんでした。通信状況を確認して、もう一度お試しください。"
        actionLabel="再試行"
        actionAriaLabel="トピック一覧の読み込みを再試行"
        actionDisabled={tState.list.loading || busy}
        onaction={() => void controller.loadMoreTopics()}
      />
    {/if}
    <fieldset class="reply-panel__move-fieldset" disabled={busy}>
      <legend class="reply-panel__move-legend">移動先</legend>
      {#if moveOptions.length > 0 || moveDestinationUnavailable}
        <label class="reply-panel__move-choice">
          <input
            type="radio"
            name="move_destination_mode"
            value="existing"
            checked={moveMode === 'existing'}
            onchange={() => {
              moveMode = 'existing'
              moveError = null
              moveRetry = null
              moveRefreshFailed = false
              moveTopic = selectableTopics.find((t) => t.topicId === moveTopicId) ?? selectableTopics[0] ?? null
            }}
          />
          <span>既存のトピック</span>
        </label>
      {/if}
      <label class="reply-panel__move-choice">
        <input
          bind:this={moveNewRadioRef}
          type="radio"
          name="move_destination_mode"
          value="new"
          checked={moveMode === 'new'}
          onchange={() => {
            moveMode = 'new'
            moveError = null
            moveRetry = null
            moveRefreshFailed = false
          }}
        />
        <span>新しいトピック</span>
      </label>
    </fieldset>

    {#if moveMode === 'existing' && (moveOptions.length > 0 || moveDestinationUnavailable)}
      <label class="reply-panel__move-field">
        <span class="reply-panel__move-label">移動先のトピック</span>
        <select
          bind:this={moveSelectRef}
          class="reply-panel__move-select"
          aria-label="移動先のトピック"
          value={moveDestinationUnavailable ? '' : moveTopicId}
          disabled={busy}
          onchange={(e) => {
            const selected = moveOptions.find((t) => t.topicId === e.currentTarget.value)
            if (selected) moveTopic = selected
            moveError = null
            moveRetry = null
            moveRefreshFailed = false
          }}
        >
          {#if moveDestinationUnavailable}
            <option value="" disabled>移動先のトピックを選択してください</option>
          {/if}
          {#each moveOptions as t (t.topicId)}
            <option value={t.topicId}>{t.baseline?.summary.name ?? 'トピック'}</option>
          {/each}
        </select>
      </label>
      {#if moveDestinationUnavailable}
        <StatusBanner
          tone="danger"
          role="alert"
          message="選択中のトピックは利用できなくなりました。別のトピックを選択してください。"
        />
      {/if}
      {#if topics && tState && !targetUnavailable && !tState.unavailable && ((tState.list.asOfSeq !== undefined && tState.list.hasMore) || tState.list.loading)}
        <div class="reply-panel__move-older" aria-busy={tState.list.loading}>
          {#if tState.list.asOfSeq !== undefined && tState.list.hasMore}
            <div class="reply-panel__move-older-action">
              <Button
                variant="secondary"
                disabled={tState.list.loading || busy}
                onclick={() => void controller.loadMoreTopics()}
              >
                以前のトピックを読み込む
              </Button>
            </div>
          {/if}
          {#if tState.list.loading}
            <Skeleton rows={2} label="以前のトピックを読み込み中" />
          {/if}
          {#if tState.list.error}
            <StatusBanner
              tone="danger"
              role="alert"
              message="以前のトピックを読み込めませんでした。通信状況を確認して、もう一度お試しください。"
              actionLabel="読み込みを再試行"
              actionAriaLabel="以前のトピックの読み込みを再試行"
              actionDisabled={tState.list.loading || busy}
              onaction={() => void controller.loadMoreTopics()}
            />
          {/if}
        </div>
      {/if}
    {:else}
      <Input
        bind:inputRef={moveTopicNameRef}
        label="新しいトピック名"
        name="move_topic_name"
        required
        disabled={busy}
        bind:value={moveTopicName}
        oninput={() => {
          moveError = null
          moveRetry = null
          moveRefreshFailed = false
        }}
      />
    {/if}

    {#if moveError || chainReadFailed}
      <StatusBanner
        tone="danger"
        role="alert"
        message={moveError ?? chainLoadError}
        actionLabel={!busy && displayedMoveRetry ? '再試行' : canReloadMoveChain ? '再読み込み' : undefined}
        actionAriaLabel={!busy && displayedMoveRetry ? '移動を再試行' : undefined}
        onaction={!busy && displayedMoveRetry ? () => void controller.retry() : canReloadMoveChain ? () => void controller.reloadChain() : undefined}
        secondaryActionLabel={displayedMoveRetry && canReloadMoveChain ? '再読み込み' : undefined}
        onsecondaryaction={displayedMoveRetry && canReloadMoveChain ? () => void controller.reloadChain() : undefined}
      />
    {/if}

    <div class="reply-panel__move-actions">
      <Button variant="primary" type="submit" disabled={moveSubmitDisabled}>トピックに移動</Button>
    </div>
  </form>
</Dialog>

<style>
  .reply-panel__move-form {
    display: grid;
    gap: var(--space-12);
    min-width: 0;
  }

  .reply-panel__move-status {
    margin: 0;
    font-size: var(--font-size-13);
    color: var(--text2);
  }

  .reply-panel__move-fieldset {
    display: grid;
    gap: var(--space-8);
    margin: 0;
    padding: 0;
    border: 0;
    min-width: 0;
  }

  .reply-panel__move-legend {
    margin: 0;
    padding: 0;
    font-size: var(--font-size-14);
    font-weight: var(--font-weight-medium);
    color: var(--text);
  }

  .reply-panel__move-choice {
    display: inline-flex;
    align-items: center;
    gap: var(--space-8);
    min-height: var(--touch-target);
    padding: var(--space-4) var(--space-8);
    font-size: var(--font-size-14);
    color: var(--text);
    cursor: pointer;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .reply-panel__move-choice input {
    margin: 0;
    accent-color: var(--primary);
  }

  .reply-panel__move-field {
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }

  .reply-panel__move-label {
    font-size: var(--font-size-14);
    font-weight: var(--font-weight-medium);
    color: var(--text);
  }

  .reply-panel__move-select {
    width: 100%;
    min-width: 0;
    min-height: var(--touch-target);
    padding: var(--space-4) var(--space-8);
    background-color: var(--surface);
    color: var(--text);
    border: 1px solid var(--border-input);
    border-radius: var(--radius-8);
    font-family: var(--font-sans);
    font-size: var(--font-size-14);
  }

  .reply-panel__move-older {
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  .reply-panel__move-older-action {
    justify-self: start;
  }

  .reply-panel__move-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-8);
  }
</style>
