<script lang="ts" generics="T, U">
  import { tick, untrack, type Snippet } from 'svelte'
  import { createRowWindow, type RowRange } from '../row-window'
  import type { ViewportController, ViewportRowCause, ViewportTicket } from '../viewport-controller'

  let { items, rowId, confirmedSeq, container, label, class: className = '', children,
    pendingItems, pendingId, pendingStatus, pendingRow, pendingClass = '',
    itemClass = '', followBottom = false, viewport, rowCauses, onvisible = () => {}, onfocuslost = () => {}, onmounted = () => {} }: {
    items: T[]
    rowId: (item: T) => string
    confirmedSeq?: (item: T) => number | null
    container: HTMLElement | null
    label: string
    class?: string
    itemClass?: string | ((item: T) => string)
    followBottom?: boolean
    viewport?: ViewportController
    rowCauses?: ReadonlyMap<string, ViewportRowCause>
    children: Snippet<[T, number]>
    pendingItems: U[]
    pendingId: (item: U) => string
    pendingStatus: (item: U) => string
    pendingRow: Snippet<[U]>
    pendingClass?: string
    onvisible?: () => void
    onfocuslost?: () => void
    onmounted?: (ids: string[]) => void
  } = $props()
  let list = $state<HTMLElement | null>(null)
  let topSpacer = $state<HTMLElement | null>(null)
  let bottomSpacer = $state<HTMLElement | null>(null)
  let range = $state<RowRange>({ start: 0, end: 12, top: 0, bottom: 0 })
  let revealing = false
  let focusedBeforeReorder: { node: HTMLElement; ticket?: ViewportTicket } | null = null
  const window = createRowWindow(next => { range = next }, () => onvisible(), () => onfocuslost(), () => {
    if (viewport || revealing || !untrack(() => followBottom)) return
    void tick().then(() => { if (!revealing && container) container.scrollTop = container.scrollHeight }).catch(console.error)
  }, { get: () => viewport, afterUpdate: tick })
  const rowIds = $derived([...items.map(rowId), ...pendingItems.map(item => `pending:${pendingId(item)}`)])
  // Update the visible range before Svelte diffs the keyed {#each} so prepends do not transiently unmount focused rows,
  // deferring scrollTop writes until after the DOM grows to avoid clamping against old scroll bounds.
  $effect.pre(() => {
    const ids = rowIds
    const causes = rowCauses
    untrack(() => window.setRows(ids, { deferScroll: true, causes }))
  })
  // Moving a keyed <li> via insertBefore blurs a focused descendant in Chromium; restore it unless focus moved intentionally.
  $effect.pre(() => {
    void items.slice(range.start, range.end).map(rowId)
    const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
    focusedBeforeReorder = active && typeof active.focus === 'function' && list?.contains(active)
      ? { node: active, ticket: viewport?.snapshot() }
      : null
  })
  $effect(() => {
    void items.slice(range.start, range.end).map(rowId)
    const saved = focusedBeforeReorder
    focusedBeforeReorder = null
    if (!saved) return
    const target = saved.node
    if (viewport) {
      if (saved.ticket && list?.contains(target)) viewport.focus(saved.ticket, target, target, true)
      return
    }
    if (!target || target.isConnected === false || !list?.contains(target)) return
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (active === null || active === document.body || active === document.documentElement) {
      target.focus({ preventScroll: true })
    }
  })
  $effect(() => { if (container && list) return window.connect(container, list) })
  $effect(() => {
    topSpacer?.style.setProperty('--row-space', `${range.top}px`)
    bottomSpacer?.style.setProperty('--row-space', `${range.bottom}px`)
  })
  $effect(() => {
    void rowIds
    untrack(() => window.commitScroll())
  })
  $effect(() => {
    const ids = items.slice(range.start, range.end).map(rowId)
    untrack(() => onmounted(ids))
  })
  function attach(node: HTMLElement, id: string) { return window.attach(node, id) }
  function rowContainer(id: string) {
    return list?.querySelector<HTMLElement>(`[data-window-id="${CSS.escape(id)}"]`)
  }
  function messageRow(id: string) {
    return list?.querySelector<HTMLElement>(`[data-window-id="${CSS.escape(id)}"] .ui-message-row`)
  }

  export async function reveal(id: string, focus = false, align: 'start' | 'end' | 'marker' = 'start', ticket?: ViewportTicket) {
    const windowAlign = align === 'end' ? 'end' : 'start'
    if (viewport) {
      const controller = viewport
      const placement = ticket ?? controller.beginNavigation()
      await controller.reveal(placement, {
        mount: () => window.reveal(id, windowAlign, placement),
        find: () => messageRow(id),
        ...(align === 'marker'
          ? {
              scrollTarget: () =>
                rowContainer(id)?.querySelector<HTMLElement>('[data-read-marker="true"]') ?? rowContainer(id),
            }
          : {}),
        finish: () => window.finishReveal(placement),
        afterUpdate: tick,
        align: windowAlign,
      }, focus)
      return
    }
    const mounted = messageRow(id)
    if (mounted && focus && align !== 'marker') { mounted.focus(); return }
    revealing = true
    window.reveal(id, windowAlign)
    await tick()
    if (focus) {
      if (typeof requestAnimationFrame !== 'undefined') await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      window.reveal(id, windowAlign)
      await tick()
      list?.querySelector<HTMLElement>(`[data-window-id="${CSS.escape(id)}"] .ui-message-row`)?.focus({ preventScroll: true })
    }
    revealing = false
  }
</script>

<ul bind:this={list} class={className} aria-label={label}>
  <li bind:this={topSpacer} aria-hidden="true" class="spacer"></li>
  {#each items.slice(range.start, range.end) as item, index (rowId(item))}
    <li class={typeof itemClass === 'function' ? itemClass(item) : itemClass} use:attach={rowId(item)} data-window-id={rowId(item)} data-message-id={rowId(item)}
      aria-posinset={range.start + index + 1} aria-setsize={items.length + pendingItems.length}
      data-confirmed-seq={confirmedSeq?.(item) ?? undefined}>
      {@render children(item, range.start + index)}
    </li>
  {/each}
  {#each pendingItems.slice(Math.max(0, range.start - items.length), Math.max(0, range.end - items.length)) as item, index (pendingId(item))}
    <li class={pendingClass} use:attach={`pending:${pendingId(item)}`} data-window-id={`pending:${pendingId(item)}`}
      data-status={pendingStatus(item)} aria-posinset={Math.max(range.start, items.length) + index + 1}
      aria-setsize={items.length + pendingItems.length}>
      {@render pendingRow(item)}
    </li>
  {/each}
  <li bind:this={bottomSpacer} aria-hidden="true" class="spacer"></li>
</ul>

<style>
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-4); min-width: 0; flex-shrink: 0; }
  li { min-width: 0; flex-shrink: 0; }
  .spacer { height: var(--row-space); pointer-events: none; margin-block: -2px; }
</style>
