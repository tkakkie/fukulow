<script lang="ts">
  import type { Message } from '../api'
  import type { MentionName } from '../mentions'
  import { tokenizeChannelDescription, tokenizeMessageBody, type BlockToken, type InlineToken } from '../message-format'
  import { parseInAppUrl, type NavigationTarget } from '../navigation-url'

  let {
    body,
    bodyId,
    format = 'message',
    mentions = [],
    resolveMentionName,
    pending = false,
    linkTabindex = -1,
    origin,
    onnavigate,
    onopenprofile,
  }: {
    body: string
    bodyId?: string
    format?: 'message' | 'description' | 'description-preview'
    mentions?: Message['mentions']
    resolveMentionName?: MentionName
    pending?: boolean
    linkTabindex?: 0 | -1
    origin?: string
    onnavigate?: (target: NavigationTarget) => void
    onopenprofile?: (memberId: string, fallbackName: string, opener: HTMLElement | null) => void
  } = $props()

  const blocks = $derived(format === 'message'
    ? tokenizeMessageBody(body, mentions, pending, bodyId)
    : tokenizeChannelDescription(body, format === 'description-preview'))
  const acceptedNames = $derived(
    new Map((mentions ?? []).map((target) => [target.member_id, target.name])),
  )

  function resolveMentionDisplayName(id: string): string | undefined {
    const fallback = acceptedNames.get(id)
    if (fallback === undefined) return undefined
    return resolveMentionName?.(id, fallback, mentions) ?? fallback
  }

  function formatMention(id: string): string {
    const name = resolveMentionDisplayName(id)
    if (name === undefined) return `@{member:${id}}`
    return `@${name}`
  }

  function handleMentionClick(e: MouseEvent, id: string) {
    if (!onopenprofile) return
    const name = resolveMentionDisplayName(id)
    if (name === undefined) return
    e.stopPropagation()
    onopenprofile(id, name, e.currentTarget instanceof HTMLElement ? e.currentTarget : null)
  }

  function shouldPreserveEmptyLine(allBlocks: BlockToken[], i: number): boolean {
    const next = allBlocks[i + 1]
    if (next !== undefined) return next.type !== 'line'
    for (let j = i - 1; j >= 0; j--) {
      const prev = allBlocks[j]
      if (prev.type !== 'line') return true
      if (prev.children.length > 0) return false
    }
    return false
  }
  function resolveInAppTarget(href: string): NavigationTarget | null {
    if (!onnavigate) return null
    const currentOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : '')
    return parseInAppUrl(href, currentOrigin)
  }

  function handleInAppClick(e: MouseEvent, target: NavigationTarget) {
    if (e.defaultPrevented || (e.button !== undefined && e.button !== 0) || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    e.preventDefault()
    onnavigate?.(target)
  }
</script>

{#snippet renderMention(id: string)}{#if onopenprofile && acceptedNames.has(id)}<button
  type="button"
  class="ui-message-body__mention ui-message-body__mention--interactive"
  tabindex={linkTabindex}
  aria-haspopup="dialog"
  onclick={(e) => handleMentionClick(e, id)}
><span class="ui-message-body__mention-label">{formatMention(id)}</span></button>{:else}<span class="ui-message-body__mention">{formatMention(id)}</span>{/if}{/snippet}

{#snippet renderInline(tokens: InlineToken[])}{#each tokens as token}{#if token.type === 'text'}{token.text}{:else if token.type === 'mention'}{@render renderMention(token.id)}{:else if token.type === 'code'}<code class="ui-message-body__inline-code">{#each token.children as child}{#if child.type === 'text'}{child.text}{:else}{@render renderMention(child.id)}{/if}{/each}</code>{:else if token.type === 'link'}{@const inAppTarget = resolveInAppTarget(token.href)}{#if inAppTarget}<a
  class="ui-message-body__link"
  href={token.href}
  tabindex={linkTabindex}
  onclick={(e) => handleInAppClick(e, inAppTarget)}
>{token.text}</a>{:else}<a
  class="ui-message-body__link"
  href={token.href}
  target="_blank"
  rel="noopener noreferrer"
  tabindex={linkTabindex}
>{token.text}</a>{/if}{:else if token.type === 'bold'}<strong class="ui-message-body__bold">{@render renderInline(token.children)}</strong>{:else if token.type === 'strikethrough'}<del class="ui-message-body__strike">{@render renderInline(token.children)}</del>{/if}{/each}{/snippet}

<div class="body ui-message-body" class:description-preview={format === 'description-preview'}>{#each blocks as block, i}{#if i > 0 && block.type === 'line' && blocks[i - 1].type === 'line'}{'\n'}{/if}{#if block.type === 'line'}{#if block.children.length === 0}{#if shouldPreserveEmptyLine(blocks, i)}{'\n'}{/if}{:else}{@render renderInline(block.children)}{/if}{:else if block.type === 'code_block'}<pre class="ui-message-body__code-block"><code>{#each block.children as child}{#if child.type === 'text'}{child.text}{:else}{@render renderMention(child.id)}{/if}{/each}</code></pre>{:else if block.type === 'quote'}<blockquote class="ui-message-body__quote">{#each block.lines as line, lineIdx}{#if lineIdx > 0}{'\n'}{/if}{@render renderInline(line)}{/each}</blockquote>{/if}{/each}</div>

<style>
  .ui-message-body {
    min-width: 0;
  }

  .description-preview {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: pre;
    color: var(--text2);
    font-size: var(--font-size-13);
  }

  .ui-message-body__link {
    color: var(--link);
    text-decoration: underline;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .ui-message-body__inline-code {
    padding: 0 var(--space-4);
    border-radius: var(--radius-8);
    background-color: var(--bg);
    border: 1px solid var(--border);
    font-size: var(--font-size-13);
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .ui-message-body__code-block {
    margin: var(--space-4) 0;
    padding: var(--space-8) var(--space-12);
    border-radius: var(--radius-8);
    background-color: var(--bg);
    border: 1px solid var(--border);
    font-size: var(--font-size-13);
    line-height: var(--line-height-base);
    white-space: pre;
    overflow-x: auto;
    max-width: 100%;
    min-width: 0;
  }

  .ui-message-body__quote {
    margin: var(--space-4) 0;
    padding: var(--space-4) var(--space-12);
    border-left: var(--space-4) solid var(--border-input);
    color: var(--text2);
    min-width: 0;
  }

  .ui-message-body__bold {
    font-weight: var(--font-weight-semibold);
  }

  .ui-message-body__mention--interactive {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    vertical-align: baseline;
    min-width: var(--touch-target);
    min-height: var(--touch-target);
    /* Keep the 44px/32px touch target without inflating the inline line-box height (docs/ui.md §3, §8). */
    margin-block-start: min(0px, round(down, calc((1lh - var(--touch-target)) / 2), 1px));
    margin-block-end: min(0px, round(up, calc((1lh - var(--touch-target)) / 2), 1px));
    max-width: 100%;
    border: none;
    background: transparent;
    padding: 0;
    font-family: var(--font-sans);
    font-size: var(--font-size-15);
    font-weight: var(--font-weight-regular);
    line-height: var(--line-height-message);
    color: var(--link);
    text-align: left;
    overflow-wrap: anywhere;
    word-break: break-word;
    cursor: pointer;
    border-radius: var(--radius-8);
  }

  /* Positioned so the visible label paints, and is hit-tested, above a neighbouring trigger's extended target. */
  .ui-message-body__mention-label {
    position: relative;
  }

  .ui-message-body__inline-code .ui-message-body__mention--interactive,
  .ui-message-body__code-block .ui-message-body__mention--interactive {
    font-size: var(--font-size-13);
    line-height: var(--line-height-base);
  }

  .ui-message-body__mention--interactive:hover {
    text-decoration: underline;
  }
</style>
