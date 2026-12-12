<script lang="ts">
  import { applyComposerFormat, type ComposerFormatKind } from './composer-format'
  import { composerLengthHint } from './composer-length-hint'
  import {
    emojiKey,
    isImeComposing,
    isRepeatedSubmitEnter,
    mentionKey,
    shouldFocusLatestMessageOnArrowUp,
    shouldSubmitOnEnter,
    type KeyEventLike,
  } from './composer-keys'
  import { emojiShortcodeCandidates, emojiShortcodeQuery, insertEmojiShortcode } from './emoji-shortcodes'
  import { focusTarget, submitAndFocusComposer } from './focus-management'
  import { tick } from 'svelte'
  import type { Member } from './api'
  import { mentionQuery, mentionCandidates, insertMention } from './mentions'
  import type { ReactionEmojiItem } from './reaction-emoji'
  import Button from './ui/Button.svelte'
  import Input from './ui/Input.svelte'
  import StatusBanner from './ui/StatusBanner.svelte'

  let {
    value,
    members = [],
    onmentionrequest,
    topicValue = '',
    allowTopicName = false,
    placeholder = 'メッセージを入力',
    submitDisabled = false,
    error = null,
    disabled = false,
    textareaRef = $bindable(null),
    topicInputRef = $bindable(null),
    oninput,
    ontopicinput,
    onsubmit,
    onarrowupempty,
  }: {
    value: string
    members?: readonly Member[]
    onmentionrequest?: () => void
    topicValue?: string
    allowTopicName?: boolean
    placeholder?: string
    submitDisabled?: boolean
    error?: string | null
    disabled?: boolean
    textareaRef?: HTMLInputElement | HTMLTextAreaElement | null
    topicInputRef?: HTMLInputElement | HTMLTextAreaElement | null
    oninput: (body: string) => void
    ontopicinput?: (topicName: string) => void
    onsubmit: () => Promise<boolean>
    onarrowupempty?: () => void
  } = $props()

  const id = $props.id()
  let caret = $state(0), selectionCollapsed = $state(true), active = $state(0)
  let mentionDismissed = $state(true), emojiDismissed = $state(true)
  let dismissedEmojiKey = $state<string | null>(null)
  let compositionActive = $state(false), inputComposing = $state(false)
  let listRef = $state<HTMLDivElement | null>(null)
  const composing = $derived(compositionActive || inputComposing)
  const mentionActiveQuery = $derived(
    !disabled && !mentionDismissed ? mentionQuery(value, caret) : null,
  )
  const mentionList = $derived(mentionActiveQuery ? mentionCandidates(members, mentionActiveQuery.query) : [])
  const mentionOpen = $derived(mentionActiveQuery !== null && mentionList.length > 0)
  const emojiActiveQuery = $derived(
    !disabled && !emojiDismissed && !composing && !mentionActiveQuery && selectionCollapsed
      ? emojiShortcodeQuery(value, caret)
      : null,
  )
  const emojiList = $derived(emojiActiveQuery ? emojiShortcodeCandidates(emojiActiveQuery.query) : [])
  const emojiOpen = $derived(!mentionOpen && emojiActiveQuery !== null && emojiList.length > 0)
  const lengthHint = $derived(composerLengthHint(value))
  const activeCount = $derived(mentionOpen ? mentionList.length : emojiOpen ? emojiList.length : 0)
  const selected = $derived(Math.min(active, Math.max(0, activeCount - 1)))
  const activeListboxId = $derived(mentionOpen ? `${id}-mentions` : emojiOpen ? `${id}-emoji` : undefined)
  const activeOptionId = $derived(
    mentionOpen ? `${id}-mention-${selected}` : emojiOpen ? `${id}-emoji-${selected}` : undefined,
  )
  $effect(() => {
    const option = listRef?.children[selected]
    if (option instanceof HTMLElement) option.scrollIntoView({ block: 'nearest' })
  })
  $effect(() => {
    const el = textareaRef
    if (!el) return
    const onTextareaSelectionChange = () => {
      syncCaret()
    }
    const onSelectionChange = () => {
      if (document.activeElement === el) syncCaret()
    }
    el.addEventListener('selectionchange', onTextareaSelectionChange)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      el.removeEventListener('selectionchange', onTextareaSelectionChange)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  })
  function emojiQueryKey(q: { start: number; query: string } | null): string | null {
    return q ? `${q.start}:${q.query}` : null
  }
  function readSelection(fallbackLength = value.length): { caret: number; collapsed: boolean } {
    if (!textareaRef) return { caret: fallbackLength, collapsed: true }
    const start = textareaRef.selectionStart
    const end = textareaRef.selectionEnd
    if (typeof start !== 'number') return { caret: fallbackLength, collapsed: true }
    return { caret: start, collapsed: typeof end !== 'number' || end <= start }
  }
  function syncCaret(fallbackLength = value.length): { caret: number; collapsed: boolean } {
    const next = readSelection(fallbackLength)
    if (next.caret !== caret || next.collapsed !== selectionCollapsed) {
      caret = next.caret
      selectionCollapsed = next.collapsed
      active = 0
    }
    return next
  }
  function input(body: string, event: Event) {
    const opening = mentionDismissed || mentionActiveQuery === null
    inputComposing = isImeComposing(event as Pick<KeyEventLike, 'isComposing' | 'keyCode' | 'which'>)
    oninput(body)
    const { caret: nextCaret, collapsed } = syncCaret(body.length)
    mentionDismissed = false
    if (!compositionActive && !inputComposing) {
      const nextKey = emojiQueryKey(collapsed ? emojiShortcodeQuery(body, nextCaret) : null)
      if (nextKey !== dismissedEmojiKey) {
        emojiDismissed = false
        dismissedEmojiKey = null
      }
    }
    if (opening && mentionQuery(body, nextCaret)) onmentionrequest?.()
  }
  function compositionend() {
    compositionActive = false
    inputComposing = false
    const { caret: nextCaret, collapsed } = syncCaret()
    const nextKey = emojiQueryKey(collapsed ? emojiShortcodeQuery(value, nextCaret) : null)
    if (nextKey !== null && nextKey !== dismissedEmojiKey) {
      emojiDismissed = false
      dismissedEmojiKey = null
    }
  }
  async function applyInsertion(next: { body: string; caret: number }) {
    oninput(next.body); mentionDismissed = true; emojiDismissed = true; dismissedEmojiKey = null
    await tick()
    textareaRef?.focus()
    textareaRef?.setSelectionRange(next.caret, next.caret)
    caret = next.caret
    selectionCollapsed = true
  }
  async function chooseMention(member: Member) {
    const { caret: liveCaret } = syncCaret()
    const liveQuery = !disabled && !mentionDismissed ? mentionQuery(value, liveCaret) : null
    if (!liveQuery) return
    await applyInsertion(insertMention(value, liveQuery, member))
  }
  async function chooseEmoji(item: ReactionEmojiItem) {
    const { caret: liveCaret, collapsed } = syncCaret()
    const liveQuery =
      !disabled && !emojiDismissed && !composing && collapsed && !mentionQuery(value, liveCaret)
        ? emojiShortcodeQuery(value, liveCaret)
        : null
    if (!liveQuery) return
    await applyInsertion(insertEmojiShortcode(value, liveQuery, item))
  }
  function preserveSelection(event: PointerEvent) {
    if (!disabled) event.preventDefault()
  }
  async function applyFormat(kind: ComposerFormatKind) {
    const direction = textareaRef?.selectionDirection ?? undefined
    const result = applyComposerFormat({
      value,
      selectionStart: textareaRef?.selectionStart,
      selectionEnd: textareaRef?.selectionEnd,
      kind,
      disabled,
      composing,
    })
    if (!result.ok) return
    oninput(result.value)
    mentionDismissed = true
    emojiDismissed = true
    dismissedEmojiKey = null
    await tick()
    textareaRef?.focus()
    textareaRef?.setSelectionRange(result.selectionStart, result.selectionEnd, direction)
    caret = result.selectionStart
    selectionCollapsed = result.selectionStart === result.selectionEnd
  }

  function submit(e: Event) {
    e.preventDefault()
    if (disabled || submitDisabled) return
    submitAndFocusComposer(onsubmit, textareaRef)
  }

  function keydown(e: KeyboardEvent) {
    if (e.defaultPrevented || isImeComposing(e) || compositionActive) return
    const { caret: liveCaret, collapsed } = syncCaret()
    const liveMentionQuery = !disabled && !mentionDismissed ? mentionQuery(value, liveCaret) : null
    if (liveMentionQuery) {
      const liveMentionList = mentionCandidates(members, liveMentionQuery.query)
      const action = mentionKey(e)
      if (action === 'dismiss') { e.preventDefault(); e.stopPropagation(); mentionDismissed = true; return }
      if (action && liveMentionList.length) {
        e.preventDefault()
        const liveSelected = Math.min(active, liveMentionList.length - 1)
        if (action === 'accept') void chooseMention(liveMentionList[liveSelected])
        else active = (liveSelected + (action === 'next' ? 1 : -1) + liveMentionList.length) % liveMentionList.length
        return
      }
    } else if (!disabled && !emojiDismissed && !composing && collapsed) {
      const liveEmojiQuery = emojiShortcodeQuery(value, liveCaret)
      const liveEmojiList = liveEmojiQuery ? emojiShortcodeCandidates(liveEmojiQuery.query) : []
      if (liveEmojiQuery && liveEmojiList.length) {
        const action = emojiKey(e)
        if (action === 'dismiss') {
          e.preventDefault()
          e.stopPropagation()
          emojiDismissed = true
          dismissedEmojiKey = emojiQueryKey(liveEmojiQuery)
          return
        }
        if (action) {
          e.preventDefault()
          const liveSelected = Math.min(active, liveEmojiList.length - 1)
          if (action === 'accept') void chooseEmoji(liveEmojiList[liveSelected])
          else active = (liveSelected + (action === 'next' ? 1 : -1) + liveEmojiList.length) % liveEmojiList.length
          return
        }
      }
    }
    if (shouldSubmitOnEnter(e)) {
      submit(e)
      return
    }
    if (isRepeatedSubmitEnter(e)) {
      e.preventDefault()
      return
    }
    if (onarrowupempty && shouldFocusLatestMessageOnArrowUp(e, value, allowTopicName ? topicValue : '')) {
      e.preventDefault()
      onarrowupempty()
    }
  }

  function topicKeydown(e: KeyboardEvent) {
    if (isRepeatedSubmitEnter(e)) {
      e.preventDefault()
      return
    }
    if (!shouldSubmitOnEnter(e)) return
    e.preventDefault()
    if (disabled || submitDisabled) return
    if (value.trim()) {
      submit(e)
    } else {
      focusTarget(textareaRef)
    }
  }
  function submitButtonKeydown(e: KeyboardEvent) {
    if (isRepeatedSubmitEnter(e)) {
      e.preventDefault()
    }
  }
</script>

<form class="composer" onsubmit={submit}>
  {#if allowTopicName}
    <Input
      bind:inputRef={topicInputRef}
      name="topic"
      ariaLabel="トピック名"
      placeholder="トピック名（任意）"
      {disabled}
      value={topicValue}
      oninput={(v) => ontopicinput?.(v)}
      onkeydown={topicKeydown}
    />
  {/if}
  <div class="composer__editor">
    <div class="composer__format" role="group" aria-label="書式">
      <Button
        variant="icon"
        type="button"
        {disabled}
        ariaLabel="太字にする"
        title="太字にする"
        onpointerdown={preserveSelection}
        onclick={() => void applyFormat('bold')}
      ><span class="composer__format-bold" aria-hidden="true">B</span></Button>
      <Button
        variant="icon"
        type="button"
        {disabled}
        ariaLabel="インラインコードにする"
        title="インラインコードにする"
        onpointerdown={preserveSelection}
        onclick={() => void applyFormat('code')}
      ><code class="composer__format-code" aria-hidden="true">&lt;/&gt;</code></Button>
    </div>
    <div class="composer__input">
      <Input
        bind:inputRef={textareaRef}
        multiline
        rows={2}
        name="body"
        ariaLabel="メッセージ"
        {placeholder}
        {disabled}
        {value}
        oninput={input}
        onselect={() => { syncCaret() }}
        onkeyup={() => { syncCaret() }}
        onclick={() => { syncCaret() }}
        onblur={() => {
          mentionDismissed = true
          emojiDismissed = true
          dismissedEmojiKey = emojiQueryKey(selectionCollapsed ? emojiShortcodeQuery(value, caret) : null)
          compositionActive = false
          inputComposing = false
        }}
        oncompositionstart={() => { compositionActive = true }}
        oncompositionend={compositionend}
        ariaControls={activeListboxId}
        ariaActiveDescendant={activeOptionId}
        ariaDescribedBy={lengthHint ? `${id}-length` : undefined}
        onkeydown={keydown}
      />
    </div>
  </div>
  {#if lengthHint}
    <p id={id + '-length'} class={lengthHint.over ? 'composer__length composer__length--over' : 'composer__length'}>{lengthHint.text}</p>
  {/if}
  {#if mentionOpen}
    <div bind:this={listRef} id={id + '-mentions'} role="listbox" aria-label="メンションするメンバー" class="composer__mentions">
      {#each mentionList as member, index (member.id)}
        <button
          id={id + '-mention-' + index}
          type="button"
          role="option"
          aria-selected={index === selected}
          tabindex="-1"
          onpointerdown={(event) => { event.preventDefault(); void chooseMention(member) }}
          onclick={() => void chooseMention(member)}
        >{member.name}</button>
      {/each}
    </div>
  {:else if emojiOpen}
    <div bind:this={listRef} id={id + '-emoji'} role="listbox" aria-label="絵文字の候補" class="composer__mentions">
      {#each emojiList as item, index (item.emoji)}
        <button
          id={id + '-emoji-' + index}
          type="button"
          role="option"
          aria-selected={index === selected}
          tabindex="-1"
          onpointerdown={(event) => { event.preventDefault(); void chooseEmoji(item) }}
          onclick={() => void chooseEmoji(item)}
        >{item.emoji} {item.label}</button>
      {/each}
    </div>
  {/if}
  {#if error}
    <StatusBanner tone="danger" role="alert" message={error} />
  {/if}
  <div class="composer__actions">
    <Button
      variant="primary"
      type="submit"
      disabled={disabled || submitDisabled || !value.trim()}
      onkeydown={submitButtonKeydown}
    >送信</Button>
  </div>
</form>

<style>
  .composer {
    display: grid;
    gap: var(--space-8);
    padding: var(--space-12);
    background-color: var(--bg);
    border-radius: var(--radius-16);
    min-width: 0;
  }

  .composer__mentions {
    display: grid;
    max-height: 240px;
    overflow-y: auto;
    background: var(--surface);
    border-radius: var(--radius-8);
  }
  .composer__mentions button {
    min-height: var(--touch-target);
    border: 0;
    padding: var(--space-8) var(--space-12);
    background: var(--surface);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: var(--font-size-15);
    text-align: left;
    overflow-wrap: anywhere;
  }
  .composer__mentions button[aria-selected='true'] { background: var(--tint); color: var(--on-tint); }
  .composer__editor {
    display: flex;
    align-items: flex-start;
    gap: var(--space-8);
    min-width: 0;
  }
  .composer__input {
    flex: 1 1 0;
    min-width: 0;
  }
  .composer__length {
    margin: 0;
    color: var(--text2);
    font-size: var(--font-size-12);
    text-align: right;
  }
  .composer__length--over { color: var(--danger); }
  .composer__actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-8);
  }
  .composer__format {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    flex-shrink: 0;
  }
  .composer__format-bold {
    font-weight: var(--font-weight-semibold);
  }
  .composer__format-code {
    font-size: var(--font-size-13);
  }
</style>
