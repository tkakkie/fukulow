<script lang="ts">
  import type { FocusableTarget } from '../focus-management'
  import Dialog from './Dialog.svelte'
  import StatusBanner from './StatusBanner.svelte'

  let {
    open = false,
    busy = false,
    senderName = '',
    body = '',
    error = null,
    versionConflict = false,
    conflictUnresolved = false,
    alreadyDeleted = false,
    archived = false,
    archiveStatePending = false,
    returnFocusFallback = null,
    onconfirm,
    oncancel,
  }: {
    open?: boolean
    busy?: boolean
    senderName?: string
    body?: string
    error?: string | null
    versionConflict?: boolean
    conflictUnresolved?: boolean
    alreadyDeleted?: boolean
    archived?: boolean
    archiveStatePending?: boolean
    returnFocusFallback?: FocusableTarget | null
    onconfirm: () => void
    oncancel: () => void
  } = $props()
</script>

<Dialog
  {open}
  {busy}
  allowCancelWhileBusy
  confirmDisabled={conflictUnresolved || archived || archiveStatePending}
  title="メッセージを削除"
  description="このメッセージを削除しますか？この操作は取り消せません。"
  cancelLabel={alreadyDeleted ? '閉じる' : 'キャンセル'}
  confirmLabel={alreadyDeleted ? undefined : (versionConflict ? '最新の内容で削除' : '削除')}
  {returnFocusFallback}
  onconfirm={alreadyDeleted ? undefined : onconfirm}
  {oncancel}
>
  <div class="delete-message-dialog">
    {#if !alreadyDeleted}
      <blockquote class="delete-message-dialog__preview">
        {#if senderName}
          <p class="delete-message-dialog__sender">{senderName}</p>
        {/if}
        <p class="delete-message-dialog__body">{body}</p>
      </blockquote>
    {/if}
    {#if error}
      <StatusBanner tone="danger" role="alert" message={error} />
    {/if}
  </div>
</Dialog>

<style>
  .delete-message-dialog {
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  .delete-message-dialog__preview {
    margin: 0;
    padding: var(--space-8) var(--space-12);
    background-color: var(--bg);
    border-radius: var(--radius-8);
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }

  .delete-message-dialog__sender {
    margin: 0;
    font-size: var(--font-size-13);
    font-weight: var(--font-weight-semibold);
    color: var(--text2);
    overflow-wrap: anywhere;
  }

  .delete-message-dialog__body {
    margin: 0;
    font-size: var(--font-size-14);
    color: var(--text);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
