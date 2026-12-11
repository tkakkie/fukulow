<script lang="ts">
  import { tick } from 'svelte'
  import type { NavigationTarget } from './navigation-url'
  import Button from './ui/Button.svelte'
  import Input from './ui/Input.svelte'
  import MessageBody from './ui/MessageBody.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  let { description, canEdit, disabled, onsave, onnavigate }: {
    description: string | null
    canEdit: boolean
    disabled: boolean
    onsave: (value: string) => Promise<string | null>
    onnavigate?: (target: NavigationTarget) => void
  } = $props()

  const limit = 250
  let editing = $state(false)
  let draft = $state('')
  let busy = $state(false)
  let error = $state('')
  let input = $state<HTMLInputElement | HTMLTextAreaElement | null>(null)
  let editButton = $state<HTMLButtonElement | null>(null)
  const count = $derived(Array.from(draft).length)
  const tooLong = $derived(count > limit)

  $effect(() => {
    if (!canEdit) editing = false
  })

  async function edit() {
    draft = description ?? ''
    error = ''
    editing = true
    await tick()
    input?.focus()
  }

  async function closeEditor() {
    editing = false
    await tick()
    editButton?.focus()
  }

  async function save(event: SubmitEvent) {
    event.preventDefault()
    if (!editing || !canEdit || disabled || busy || tooLong) return
    busy = true
    error = ''
    try {
      error = await onsave(draft) ?? ''
    } finally {
      busy = false
    }
    if (!error) await closeEditor()
  }
</script>

{#if description !== null || canEdit}
  <section class="channel-description" aria-label="説明">
    <h3>説明</h3>
    {#if description}
      <MessageBody body={description} format="description" linkTabindex={0} {onnavigate} />
    {/if}
    {#if error}
      <StatusBanner tone="danger" role="alert" message={error} />
    {/if}
    {#if canEdit && editing}
      <form onsubmit={save}>
        <Input ariaLabel="説明" name="description" multiline rows={4} disabled={busy || disabled}
          bind:inputRef={input} bind:value={draft} />
        <p class="counter">{count}/{limit}</p>
        {#if tooLong}
          <p class="limit">説明は250文字以内で入力してください。</p>
        {/if}
        <div class="actions">
          <Button variant="primary" type="submit" disabled={busy || disabled || tooLong}>保存</Button>
          <Button disabled={busy} onclick={() => { error = ''; void closeEditor() }}>キャンセル</Button>
        </div>
      </form>
    {:else if canEdit}
      <div class="actions">
        <Button bind:buttonRef={editButton} disabled={busy || disabled} onclick={edit}>
          {description ? '説明を編集' : '説明を追加'}
        </Button>
      </div>
    {/if}
  </section>
{/if}

<style>
  .channel-description, form {
    display: grid;
    gap: var(--space-8);
    min-width: 0;
  }

  h3, .counter, .limit {
    margin: 0;
    font-size: var(--font-size-13);
  }

  .counter {
    color: var(--text2);
  }

  .limit {
    color: var(--danger);
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-8);
  }
</style>
