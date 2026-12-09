import type { ViewportController, ViewportRowCause, ViewportTicket } from './viewport-controller'

export const ROW_ESTIMATE = 112
export const ROW_OVERSCAN = 560
export type RowRange = { start: number; end: number; top: number; bottom: number }

export function rowRange(offsets: readonly number[], top: number, height: number): RowRange {
  const count = offsets.length - 1
  let start = 0, end = count
  while (start < count && offsets[start + 1] < top - ROW_OVERSCAN) start++
  end = start
  while (end < count && offsets[end] <= top + height + ROW_OVERSCAN) end++
  return { start, end, top: offsets[start] ?? 0, bottom: (offsets[count] ?? 0) - (offsets[end] ?? 0) }
}

function causeForRow(id: string, causes: ReadonlyMap<string, ViewportRowCause> | undefined): ViewportRowCause {
  return causes?.get(id) ?? { kind: id.startsWith('pending:') ? 'pending' : 'layout' }
}

type RowWindowViewport = {
  get: () => ViewportController | undefined
  afterUpdate: () => Promise<void>
}

/** DOM observation is per attached row; a list update never measures the complete history. */
export function createRowWindow(
  update: (range: RowRange) => void,
  visible: () => void,
  focusLost: () => void,
  laidOut = () => {},
  viewport?: RowWindowViewport,
) {
  let ids: string[] = [], offsets = [0]
  let root: HTMLElement | null = null, list: HTMLElement | null = null
  let resize: ResizeObserver | undefined, intersection: IntersectionObserver | undefined
  const heights = new Map<string, number>(), nodes = new Map<string, HTMLElement>()
  let focused: HTMLElement | null = null
  let focusedId: string | null = null
  let pendingScrollTop: number | null = null
  let pendingLayout = false
  let reveal: { ticket: ViewportTicket; id: string; align: 'start' | 'end' } | undefined
  let managedLayout: { controller: ViewportController; ticket: ViewportTicket; causes: ViewportRowCause[] } | null = null
  let causes: ReadonlyMap<string, ViewportRowCause> | undefined
  let range: RowRange = { start: 0, end: 0, top: 0, bottom: 0 }
  const listTop = () => root && list ? (list.offsetTop ?? 0) - (root.offsetTop ?? 0) : 0
  const currentLayout = (controller = viewport?.get()) =>
    managedLayout && managedLayout.controller === controller && controller.isCurrent(managedLayout.ticket)
      ? managedLayout : null
  const revealTop = (id: string, align: 'start' | 'end') => {
    const index = ids.indexOf(id)
    if (!root || index < 0) return
    return Math.max(0, listTop() + offsets[align === 'end' ? index + 1 : index] -
      (align === 'end' ? root.clientHeight : 0))
  }
  const effectiveScrollTop = () => {
    if (reveal && viewport?.get()?.isCurrent(reveal.ticket)) {
      const top = revealTop(reveal.id, reveal.align)
      if (top !== undefined) return top
    }
    return ((!managedLayout || currentLayout()) ? pendingScrollTop : null) ?? root?.scrollTop ?? 0
  }
  const relativeTop = (scrollTop = effectiveScrollTop()) => Math.max(0, scrollTop - listTop())
  const activeFocusedId = () => {
    if (focusedId !== null) return focusedId
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (!active) return null
    for (const [id, node] of nodes) if (node === active || node.contains(active)) return id
    return null
  }
  const anchor = () => {
    const rawTop = effectiveScrollTop() - listTop()
    const top = Math.max(0, rawTop)
    let index = 0
    while (index + 1 < offsets.length && offsets[index + 1] <= top) index++
    const currentFocusedId = activeFocusedId()
    const focusedIndex = currentFocusedId !== null ? ids.indexOf(currentFocusedId) : -1
    return {
      id: ids[index],
      offset: rawTop - offsets[index],
      focused: focusedIndex >= 0 ? { id: currentFocusedId!, offset: rawTop - offsets[focusedIndex] } : undefined,
    }
  }
  const refresh = (scrollTop?: number) => {
    const top = viewport?.get()?.displayed === false ? (root?.scrollTop ?? 0) : scrollTop
    const next = rowRange(offsets, relativeTop(top), root?.clientHeight || 640)
    if (Object.keys(next).some(key => next[key as keyof RowRange] !== range[key as keyof RowRange])) {
      range = next; update(range)
    }
  }
  const layout = (saved: ReturnType<typeof anchor>, deferScroll: boolean, changed: ViewportRowCause[]) => {
    offsets = [0]
    for (const id of ids) offsets.push(offsets.at(-1)! + (heights.get(id) ?? ROW_ESTIMATE) + 4)
    let targetTop: number | undefined
    if (root && saved) {
      const index = saved.id !== undefined ? ids.indexOf(saved.id) : -1
      if (index >= 0) {
        targetTop = Math.max(0, listTop() + offsets[index] + saved.offset)
      } else if (saved.focused) {
        const focusedIndex = ids.indexOf(saved.focused.id)
        if (focusedIndex >= 0) targetTop = Math.max(0, listTop() + offsets[focusedIndex] + saved.focused.offset)
      }
    }
    const controller = viewport?.get()
    if (controller && viewport) {
      const ticket = controller.snapshot()
      const previous = currentLayout(controller)
      const batch = { controller, ticket, causes: previous ? [...previous.causes, ...changed] : changed }
      // A projection page with only layout changes keeps its measured anchor.
      const follow = !deferScroll || batch.causes.some(cause => cause.kind !== 'layout')
        ? controller.planBatchFollow(batch.causes) : undefined
      managedLayout = batch
      controller.beginLayout(ticket)
      pendingScrollTop = targetTop ?? null
      if (controller.revealing) refresh()
      else refresh(controller.canWrite(ticket) ? targetTop : root?.scrollTop)
      const commit = () => {
        if (managedLayout !== batch) return
        // The rows have rendered even if their anchor correction has to wait for display.
        batch.causes = []
        if (currentLayout() && !controller.revealing && !follow?.(ticket) && !controller.placingBottom && targetTop !== undefined) {
          if (controller.deferLayoutWhileHidden(ticket, commit)) return
          controller.write(ticket, targetTop)
        }
        managedLayout = null
        pendingScrollTop = null
        refresh()
      }
      void viewport.afterUpdate().then(commit).catch(console.error)
      return
    }
    managedLayout = null
    if (deferScroll) {
      pendingLayout = true
      pendingScrollTop = targetTop ?? null
      refresh(targetTop)
      return
    }
    pendingLayout = false
    pendingScrollTop = null
    if (root && targetTop !== undefined) root.scrollTop = targetTop
    refresh()
    laidOut()
  }
  return {
    setRows(next: string[], options?: { deferScroll?: boolean; causes?: ReadonlyMap<string, ViewportRowCause> }) {
      const previousCauses = causes
      causes = options?.causes
      if (ids.length === next.length && ids.every((id, i) => id === next[i])) {
        const controller = viewport?.get()
        if (controller) controller.beginLayout(controller.snapshot())
        return
      }
      const saved = anchor()
      const previousIds = ids
      ids = next
      const kept = new Set(ids)
      for (const id of heights.keys()) if (!kept.has(id)) heights.delete(id)
      const changed: ViewportRowCause[] = []
      if (viewport?.get()) {
        const previous = new Set(previousIds)
        for (const id of next) {
          if (!previous.has(id)) changed.push(causeForRow(id, causes))
        }
        for (const id of previous) {
          if (kept.has(id)) continue
          const cause = causeForRow(id, previousCauses)
          changed.push(cause.kind === 'live' ? { kind: 'layout' } : cause)
        }
      }
      layout(saved, options?.deferScroll ?? false, changed)
    },
    commitScroll() {
      if (!pendingLayout) return
      pendingLayout = false
      const target = pendingScrollTop
      pendingScrollTop = null
      if (root && target !== null) root.scrollTop = target
      refresh()
      laidOut()
    },
    connect(container: HTMLElement, element: HTMLElement) {
      root = container; list = element
      const onScroll = () => refresh()
      root.addEventListener('scroll', onScroll, { passive: true })
      if (typeof ResizeObserver !== 'undefined') {
        const observer = new ResizeObserver(entries => {
          if (resize !== observer) return
          const saved = anchor()
          const changed: ViewportRowCause[] = []
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset.windowId
            const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
            if (id && (!viewport?.get() || nodes.get(id) === entry.target) && height > 0 && heights.get(id) !== height) {
              heights.set(id, height)
              changed.push(causeForRow(id, causes))
            }
          }
          if (changed.length > 0) layout(saved, false, changed)
          else {
            const controller = viewport?.get()
            if (controller) controller.beginLayout(controller.snapshot())
            refresh()
          }
        })
        resize = observer
        resize.observe(root)
      }
      if (typeof IntersectionObserver !== 'undefined') {
        intersection = new IntersectionObserver(entries => {
          if (entries.some(e => e.isIntersecting)) visible()
        }, { root, threshold: 0 })
      }
      for (const node of nodes.values()) { resize?.observe(node); intersection?.observe(node) }
      refresh()
      return () => {
        container.removeEventListener('scroll', onScroll)
        resize?.disconnect(); intersection?.disconnect(); resize = undefined; intersection = undefined
        pendingLayout = false; pendingScrollTop = null
        managedLayout = null
        reveal = undefined
        root = list = null
      }
    },
    attach(node: HTMLElement, id: string) {
      nodes.set(id, node); resize?.observe(node); intersection?.observe(node)
      const focus = () => { focused = node; focusedId = id }
      const blur = (event: FocusEvent) => {
        if (event.relatedTarget && !node.contains(event.relatedTarget as Node) && focused === node) {
          focused = null
          focusedId = null
        }
      }
      node.addEventListener('focusin', focus); node.addEventListener('focusout', blur)
      return { destroy() {
        node.removeEventListener('focusin', focus); node.removeEventListener('focusout', blur)
        if (focused === node || node.contains(document.activeElement)) {
          focused = null; focusedId = null
          if (!viewport?.get()?.revealing) focusLost()
        }
        resize?.unobserve(node); intersection?.unobserve(node); nodes.delete(id)
      } }
    },
    finishReveal(ticket: ViewportTicket) {
      if (reveal?.ticket !== ticket) return
      reveal = undefined
      managedLayout = null
      pendingScrollTop = null
      refresh()
    },
    reveal(id: string, align: 'start' | 'end' = 'start', ticket?: ViewportTicket) {
      const top = revealTop(id, align)
      if (!root || top === undefined) return
      const controller = viewport?.get()
      if (controller) {
        if (!ticket || !controller.canWrite(ticket)) return
        managedLayout = null
        pendingScrollTop = null
        reveal = { id, align, ticket }
        refresh(top)
        void viewport?.afterUpdate().then(() => {
          if (reveal?.ticket !== ticket || !root || Math.abs(root.scrollTop - top) <= 1) return
          controller.write(ticket, top)
        }).catch(console.error)
        return
      } else {
        root.scrollTop = top
      }
      pendingLayout = false
      pendingScrollTop = null
      refresh()
    },
  }
}
