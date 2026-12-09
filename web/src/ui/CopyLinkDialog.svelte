<script lang="ts">
  import { tick } from 'svelte'
  import type { FocusableTarget } from '../focus-management'
  import Dialog from './Dialog.svelte'
  import Input from './Input.svelte'

  let {
    open = false,
    url = '',
    returnFocusFallback = null,
    onclose,
  }: {
    open?: boolean
    url?: string
    returnFocusFallback?: FocusableTarget | null
    onclose: () => void
  } = $props()

  let inputRef = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)

  $effect(() => {
    if (!open || !inputRef) return
    const target = inputRef
    void tick().then(() => {
      if (!open || target !== inputRef) return
      target.focus()
      target.select()
    })
  })
</script>

<Dialog
  {open}
  title="メッセージへのリンク"
  description="クリップボードにコピーできなかったため、下のリンクを選択してコピーしてください。"
  cancelLabel="閉じる"
  {returnFocusFallback}
  oncancel={onclose}
>
  <Input
    label="メッセージへのリンク"
    value={url}
    readonly
    bind:inputRef
  />
</Dialog>
