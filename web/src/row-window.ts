import { setProgrammaticScrollTop } from './timeline-scroll'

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

/** DOM observation is per attached row; a list update never measures the complete history. */
export function createRowWindow(update: (range: RowRange) => void, visible: () => void, focusLost: () => void, laidOut = () => {}) {
  let ids: string[] = [], offsets = [0]
  let root: HTMLElement | null = null, list: HTMLElement | null = null
  let resize: ResizeObserver | undefined, intersection: IntersectionObserver | undefined
  const heights = new Map<string, number>(), nodes = new Map<string, HTMLElement>()
  let focused: HTMLElement | null = null
  let focusedId: string | null = null
  let pendingScrollTop: number | null = null
  let pendingLayout = false
  let range: RowRange = { start: 0, end: 0, top: 0, bottom: 0 }
  const listTop = () => root && list ? (list.offsetTop ?? 0) - (root.offsetTop ?? 0) : 0
  const effectiveScrollTop = () => pendingScrollTop ?? (root?.scrollTop ?? 0)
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
    const next = rowRange(offsets, relativeTop(scrollTop), root?.clientHeight || 640)
    if (Object.keys(next).some(key => next[key as keyof RowRange] !== range[key as keyof RowRange])) {
      range = next; update(range)
    }
  }
  const layout = (saved?: ReturnType<typeof anchor>, deferScroll = false) => {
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
    if (deferScroll) {
      pendingLayout = true
      pendingScrollTop = targetTop ?? null
      refresh(targetTop)
      return
    }
    pendingLayout = false
    pendingScrollTop = null
    if (root && targetTop !== undefined) setProgrammaticScrollTop(root, targetTop)
    refresh()
    laidOut()
  }
  return {
    setRows(next: string[], options?: { deferScroll?: boolean }) {
      if (ids.length === next.length && ids.every((id, i) => id === next[i])) return
      const saved = anchor()
      ids = next
      const kept = new Set(ids)
      for (const id of heights.keys()) if (!kept.has(id)) heights.delete(id)
      layout(saved, options?.deferScroll ?? false)
    },
    commitScroll() {
      if (!pendingLayout) return
      pendingLayout = false
      const target = pendingScrollTop
      pendingScrollTop = null
      if (root && target !== null) setProgrammaticScrollTop(root, target)
      refresh()
      laidOut()
    },
    connect(container: HTMLElement, element: HTMLElement) {
      root = container; list = element
      const onScroll = () => refresh()
      root.addEventListener('scroll', onScroll, { passive: true })
      if (typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(entries => {
          const saved = anchor()
          let changed = false
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset.windowId
            const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
            if (id && height > 0 && heights.get(id) !== height) { heights.set(id, height); changed = true }
          }
          if (changed) layout(saved)
          else refresh()
        })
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
        if (focused === node || node.contains(document.activeElement)) { focused = null; focusedId = null; focusLost() }
        resize?.unobserve(node); intersection?.unobserve(node); nodes.delete(id)
      } }
    },
    reveal(id: string, align: 'start' | 'end' = 'start', programmatic = true) {
      const index = ids.indexOf(id)
      if (!root || index < 0) return
      pendingLayout = false
      pendingScrollTop = null
      const target = Math.max(
        0,
        listTop() + offsets[align === 'end' ? index + 1 : index] - (align === 'end' ? root.clientHeight : 0),
      )
      if (programmatic) setProgrammaticScrollTop(root, target)
      else root.scrollTop = target
      refresh()
    },
  }
}
