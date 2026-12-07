<script lang="ts">
  import { flushSync } from 'svelte'
  import Button from '../src/ui/Button.svelte'
  import Dialog from '../src/ui/Dialog.svelte'

  let primaryState = $state.raw({ open: false, title: '基本ダイアログ', version: 1 })
  let primaryMounted = $state(true)
  let showRemovableOpener = $state(true)
  let lowerOpen = $state(false)
  let upperMounted = $state(false)
  let hideUpperOpener = $state(false)
  let stackBOpen = $state(false)
  let stackAOpen = $state(false)
  let stackCMounted = $state(false)
  let fallbackBtn = $state<HTMLButtonElement | null>(null)
  let replacementFallbackBtn = $state<HTMLButtonElement | null>(null)
  let useReplacementFallback = $state(false)
  let clearFallback = $state(false)
  let otherBtn = $state<HTMLButtonElement | null>(null)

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
    w.__closeReopenRemoveACloseFocusB = () => {
      flushSync(() => {
        primaryState = { ...primaryState, open: false }
      })
      flushSync(() => {
        primaryState = { ...primaryState, open: true }
      })
      flushSync(() => {
        showRemovableOpener = false
      })
      flushSync(() => {
        primaryState = { ...primaryState, open: false }
      })
      otherBtn?.focus()
    }
    w.__closeFocusBReopenClose = () => {
      flushSync(() => {
        primaryState = { ...primaryState, open: false }
      })
      otherBtn?.focus()
      flushSync(() => {
        primaryState = { ...primaryState, open: true }
      })
      flushSync(() => {
        primaryState = { ...primaryState, open: false }
      })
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
    w.__hideUpperOpener = () => {
      hideUpperOpener = true
    }
    w.__openStackABC = () => {
      flushSync(() => {
        stackAOpen = true
      })
      flushSync(() => {
        stackBOpen = true
      })
      stackCMounted = true
    }
    w.__unmountStackC = () => {
      stackCMounted = false
    }
    w.__closeAndUnmountPrimary = () => {
      flushSync(() => {
        primaryState = { ...primaryState, open: false }
      })
      primaryMounted = false
    }
    w.__removeOpenerCloseAndReplaceFallback = () => {
      flushSync(() => {
        showRemovableOpener = false
        primaryState = { ...primaryState, open: false }
      })
      flushSync(() => {
        useReplacementFallback = true
      })
    }
    w.__removeOpenerCloseAndUnmountPrimary = () => {
      flushSync(() => {
        showRemovableOpener = false
        primaryState = { ...primaryState, open: false }
      })
      primaryMounted = false
    }
    w.__removeOpenerCloseAndClearFallback = () => {
      flushSync(() => {
        showRemovableOpener = false
        primaryState = { ...primaryState, open: false }
      })
      flushSync(() => {
        clearFallback = true
      })
    }
    w.__removeOpenerCloseClearFallbackAndUnmountPrimary = () => {
      flushSync(() => {
        showRemovableOpener = false
        primaryState = { ...primaryState, open: false }
      })
      flushSync(() => {
        clearFallback = true
      })
      primaryMounted = false
    }
  }
</script>

<main class="dialog-harness">
  <Button testid="opener-btn" variant="secondary" onclick={openPrimary}>ダイアログを開く</Button>
  {#if showRemovableOpener}
    <Button testid="removable-opener-btn" variant="secondary" onclick={openPrimary}>削除されるボタン</Button>
  {/if}
  <Button testid="lower-opener-btn" variant="secondary" onclick={() => { lowerOpen = true }}>下のダイアログを開く</Button>
  <Button testid="other-btn" bind:buttonRef={otherBtn} variant="secondary">別のボタン</Button>
  {#if !useReplacementFallback}
    <Button testid="fallback-btn" bind:buttonRef={fallbackBtn} variant="secondary">フォールバック先</Button>
  {:else}
    <Button testid="replacement-fallback-btn" bind:buttonRef={replacementFallbackBtn} variant="secondary">差し替えフォールバック先</Button>
  {/if}

  {#if primaryMounted}
    <Dialog
      open={primaryState.open}
      title={primaryState.title}
      description={`状態 ${primaryState.version}`}
      confirmLabel="確定"
      cancelLabel="キャンセル"
      returnFocusFallback={clearFallback ? null : useReplacementFallback ? replacementFallbackBtn : fallbackBtn}
      onconfirm={closePrimary}
      oncancel={closePrimary}
    >
      <input data-testid="primary-input" type="text" aria-label="入力欄" />
    </Dialog>
  {/if}

  <Dialog
    open={lowerOpen}
    title="下のダイアログ"
    cancelLabel="閉じる"
    returnFocusFallback={fallbackBtn}
    oncancel={() => { lowerOpen = false }}
  >
    <span hidden={hideUpperOpener}>
      <Button testid="upper-opener-btn" variant="secondary" onclick={() => { upperMounted = true }}>上のダイアログを開く</Button>
    </span>
    <Button testid="lower-visible-btn" variant="secondary">下の可視ボタン</Button>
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

  <!-- Rendered in DOM order B, A, C to test open-order vs DOM-order top-layer tracking. -->
  <Dialog
    open={stackBOpen}
    title="スタックB"
    cancelLabel="閉じる"
    returnFocusFallback={fallbackBtn}
    oncancel={() => { stackBOpen = false }}
  >
    <Button testid="stack-b-btn" variant="secondary">Bの操作</Button>
  </Dialog>

  <Dialog
    open={stackAOpen}
    title="スタックA"
    cancelLabel="閉じる"
    returnFocusFallback={fallbackBtn}
    oncancel={() => { stackAOpen = false }}
  >
    <Button testid="stack-a-btn" variant="secondary">Aの操作</Button>
  </Dialog>

  {#if stackCMounted}
    <Dialog
      open={true}
      title="スタックC"
      cancelLabel="閉じる"
      returnFocusFallback={fallbackBtn}
      oncancel={() => { stackCMounted = false }}
    >
      <p>最前面のダイアログC</p>
    </Dialog>
  {/if}
</main>
