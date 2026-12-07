<script lang="ts">
  import { flushSync } from 'svelte'
  import Button from '../src/ui/Button.svelte'
  import Dialog from '../src/ui/Dialog.svelte'

  let primaryState = $state.raw({ open: false, title: '基本ダイアログ', version: 1 })
  let showRemovableOpener = $state(true)
  let lowerOpen = $state(false)
  let upperMounted = $state(false)
  let fallbackBtn = $state<HTMLButtonElement | null>(null)

  function openPrimary() {
    primaryState = { ...primaryState, open: true }
  }

  function closePrimary() {
    primaryState = { ...primaryState, open: false }
  }

  // Expose deterministic test hooks for rapid close+reopen and parent state replacement.
  if (typeof window !== 'undefined') {
    const w = window as unknown as Record<string, unknown>
    w.__closeAndReopenPrimary = () => {
      flushSync(() => {
        primaryState = { ...primaryState, open: false }
      })
      primaryState = { ...primaryState, open: true }
    }
    w.__replacePrimaryState = (title: string) => {
      primaryState = { open: true, title, version: primaryState.version + 1 }
    }
    w.__removeRemovableOpener = () => {
      showRemovableOpener = false
    }
    w.__unmountUpperDialog = () => {
      upperMounted = false
    }
  }
</script>

<main class="dialog-harness">
  <Button testid="opener-btn" variant="secondary" onclick={openPrimary}>ダイアログを開く</Button>
  {#if showRemovableOpener}
    <Button testid="removable-opener-btn" variant="secondary" onclick={openPrimary}>削除されるボタン</Button>
  {/if}
  <Button testid="lower-opener-btn" variant="secondary" onclick={() => { lowerOpen = true }}>下のダイアログを開く</Button>
  <Button testid="fallback-btn" bind:buttonRef={fallbackBtn} variant="secondary">フォールバック先</Button>

  <Dialog
    open={primaryState.open}
    title={primaryState.title}
    description={`状態 ${primaryState.version}`}
    confirmLabel="確定"
    cancelLabel="キャンセル"
    returnFocusFallback={fallbackBtn}
    onconfirm={closePrimary}
    oncancel={closePrimary}
  >
    <input data-testid="primary-input" type="text" aria-label="入力欄" />
  </Dialog>

  <Dialog
    open={lowerOpen}
    title="下のダイアログ"
    cancelLabel="閉じる"
    returnFocusFallback={fallbackBtn}
    oncancel={() => { lowerOpen = false }}
  >
    <Button testid="upper-opener-btn" variant="secondary" onclick={() => { upperMounted = true }}>上のダイアログを開く</Button>
  </Dialog>

  {#if upperMounted}
    <Dialog
      open={true}
      title="上のダイアログ"
      cancelLabel="閉じる"
      returnFocusFallback={fallbackBtn}
      oncancel={() => { upperMounted = false }}
    >
      <p>ネストされたダイアログ</p>
    </Dialog>
  {/if}
</main>
