<script lang="ts">
  import { untrack } from 'svelte'
  import { isImeComposing, shouldCloseOnEscape, shouldSubmitOnEnter } from '../composer-keys'
  import type { EditConflictState } from '../message-edit'
  import Button from './Button.svelte'
  import Input from './Input.svelte'
  import StatusBanner from './StatusBanner.svelte'

  let {
    value,
    busy = false,
    error = null,
    conflict = null,
    saveBlocked = false,
    oninput,
    onsave,
    oncancel,
  }: {
    value: string
    busy?: boolean
    error?: string | null
    conflict?: EditConflictState | null
    saveBlocked?: boolean
    oninput: (value: string) => void
    onsave: () => void
    oncancel: () => void
  } = $props()

  let textareaRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let focusedOnce = false

  $effect(() => {
    const el = textareaRef
    untrack(() => {
      if (el && !focusedOnce) {
        focusedOnce = true
        el.focus()
        const end = el.value.length
        el.setSelectionRange?.(end, end)
      }
    })
  })

  const deletedConflict = $derived(conflict?.kind === 'deleted')
  const updatedConflict = $derived(conflict?.kind === 'updated')
  const cannotSave = $derived(
    deletedConflict ||
      saveBlocked ||
      (updatedConflict && (conflict?.currentBody === null || conflict?.currentBody === undefined)),
  )

  function handleSubmit(e: Event) {
    e.preventDefault()
    if (busy || cannotSave) return
    onsave()
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.defaultPrevented || isImeComposing(e)) return
    if (shouldCloseOnEscape(e)) {
      e.preventDefault()
      e.stopPropagation()
      oncancel()
      return
    }
    if (!cannotSave && shouldSubmitOnEnter(e)) {
      e.preventDefault()
      if (!busy) onsave()
    }
  }
</script>

<form class="ui-message-edit" onsubmit={handleSubmit}>
  {#if updatedConflict}
    <div class="ui-message-edit__conflict">
      <p class="ui-message-edit__conflict-label">このメッセージは更新されました。現在の内容:</p>
      {#if conflict?.currentBody !== null && conflict?.currentBody !== undefined}
        <p class="ui-message-edit__conflict-body">{conflict.currentBody}</p>
      {/if}
    </div>
  {/if}

  <Input
    bind:inputRef={textareaRef}
    multiline
    rows={2}
    name="edit-body"
    ariaLabel="メッセージを編集"
    disabled={busy}
    {value}
    {oninput}
    onkeydown={handleKeydown}
  />

  {#if error}
    <StatusBanner tone="danger" role="alert" message={error} />
  {/if}

  <div class="ui-message-edit__actions">
    <Button variant="secondary" onclick={oncancel}>
      {deletedConflict || saveBlocked ? '閉じる' : 'キャンセル'}
    </Button>
    {#if !deletedConflict}
      <Button variant="primary" type="submit" disabled={busy || cannotSave || !value.trim()}>
        {updatedConflict ? '上書きして保存' : '保存'}
      </Button>
    {/if}
  </div>
</form>

<style>
  .ui-message-edit {
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  .ui-message-edit__conflict {
    display: grid;
    gap: var(--space-4);
    padding: var(--space-8) var(--space-12);
    background-color: var(--info-bg);
    color: var(--on-info);
    border-radius: var(--radius-8);
    font-size: var(--font-size-13);
    min-width: 0;
  }

  .ui-message-edit__conflict-label {
    margin: 0;
    font-weight: var(--font-weight-medium);
  }

  .ui-message-edit__conflict-body {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .ui-message-edit__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--space-8);
    min-width: 0;
  }
</style>
