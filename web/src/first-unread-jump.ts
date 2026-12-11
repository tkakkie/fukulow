import type { ViewportController, ViewportTicket } from './viewport-controller'

export type FirstUnreadDirection = 'up' | 'down' | null

export type FirstUnreadRow = {
  readonly id: string
  readonly created_seq: number
  readonly deleted?: boolean
}

export type FirstUnreadAnchor = {
  readonly id: string
  readonly createdSeq: number | null
  readonly boundary: number
}

export type FirstUnreadTarget =
  | { readonly status: 'none' }
  | { readonly status: 'retained'; readonly messageId: string; readonly createdSeq: number }
  | { readonly status: 'evicted'; readonly direction: 'up' }

export type FirstUnreadTargetInput = {
  readonly active: boolean
  readonly anchor: FirstUnreadAnchor | null
  readonly rows: readonly FirstUnreadRow[]
  readonly hasOlder: boolean
  readonly retainedFloor?: number | null
}

/**
 * Resolves the active visit's first-unread target from retained confirmed rows (`docs/ui.md` §8).
 * - If the original target row is retained and not deleted, targets it.
 * - If the original target is deleted (tombstone) or absent while the retained window covers its
 *   position (or no older history exists), falls through to the first remaining confirmed row
 *   after the marker boundary, or `'none'` if none remain.
 * - If the original target is older than the retained window floor and `hasOlder` is true, reports `'evicted'`.
 */
export function resolveFirstUnreadTarget(input: FirstUnreadTargetInput): FirstUnreadTarget {
  const { active, anchor, rows, hasOlder, retainedFloor } = input
  if (!active || !anchor) return { status: 'none' }

  const { id: anchorId, createdSeq: anchorSeq, boundary } = anchor
  const exact = rows.find((row) => row.id === anchorId)
  if (exact && !exact.deleted) {
    return { status: 'retained', messageId: exact.id, createdSeq: exact.created_seq }
  }

  const firstRetainedSeq = rows[0]?.created_seq ?? null
  const floorSeq =
    retainedFloor != null && firstRetainedSeq !== null
      ? Math.min(retainedFloor, firstRetainedSeq)
      : (retainedFloor ?? firstRetainedSeq)
  const boundarySeq = anchorSeq ?? boundary
  const evictedOlder =
    !exact &&
    hasOlder &&
    (floorSeq === null ||
      (anchorSeq !== null ? floorSeq > anchorSeq : floorSeq > boundary))
  if (evictedOlder) {
    return { status: 'evicted', direction: 'up' }
  }

  const fallback = rows.find(
    (row) =>
      !row.deleted &&
      row.id !== anchorId &&
      row.created_seq > boundary &&
      (anchorSeq === null || row.created_seq >= boundarySeq),
  )
  if (fallback) {
    return { status: 'retained', messageId: fallback.id, createdSeq: fallback.created_seq }
  }
  return { status: 'none' }
}

function escapeAttr(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&')
}

/**
 * Measures whether the target marker row is above (`'up'`), below (`'down'`), or inside (`null`)
 * the timeline scroll container's viewport.
 */
export function measureFirstUnreadDirection(
  container: HTMLElement | null,
  target: FirstUnreadTarget,
  allRowIds: readonly string[],
  mountedIds: readonly string[],
): FirstUnreadDirection {
  if (target.status === 'none') return null
  if (target.status === 'evicted') return target.direction
  if (!container) return null

  const cRect = container.getBoundingClientRect()
  if (cRect.height <= 0 || cRect.width <= 0) return null

  const rowEl = container.querySelector<HTMLElement>(
    `[data-message-id="${escapeAttr(target.messageId)}"]`,
  )
  if (rowEl) {
    const rRect = rowEl.getBoundingClientRect()
    if (rRect.bottom <= cRect.top) return 'up'
    if (rRect.top >= cRect.bottom) return 'down'
    return null
  }

  const targetIndex = allRowIds.indexOf(target.messageId)
  if (targetIndex < 0 || mountedIds.length === 0) return null

  let firstMounted = Number.POSITIVE_INFINITY
  let lastMounted = -1
  for (const id of mountedIds) {
    const idx = allRowIds.indexOf(id)
    if (idx < 0) continue
    if (idx < firstMounted) firstMounted = idx
    if (idx > lastMounted) lastMounted = idx
  }
  if (lastMounted < 0) return null
  if (targetIndex < firstMounted) return 'up'
  if (targetIndex > lastMounted) return 'down'
  return null
}

export type FirstUnreadRowWindow = {
  reveal(
    id: string,
    focus?: boolean,
    align?: 'start' | 'end' | 'marker',
    ticket?: ViewportTicket,
  ): Promise<void>
}

export type FirstUnreadLoadOlderOptions = {
  readonly shouldPublishError: () => boolean
  readonly joinInFlight: boolean
}

export type FirstUnreadJumpControllerOptions = {
  readonly viewport: ViewportController
  readonly getVisitKey: () => string | symbol | null
  readonly isActive: () => boolean
  readonly getAnchor: () => FirstUnreadAnchor | null
  readonly getRows: () => readonly FirstUnreadRow[]
  readonly getRetainedFloor?: () => number | null
  readonly getAllRowIds: () => readonly string[]
  readonly getMountedIds: () => readonly string[]
  readonly getScrollEl: () => HTMLElement | null
  readonly getRowWindow: () => FirstUnreadRowWindow | null
  readonly hasOlder: () => boolean
  readonly hasOlderError: () => boolean
  readonly captureAnchor: () => void
  readonly loadOlder: (options?: FirstUnreadLoadOlderOptions) => Promise<unknown>
  readonly setActiveRowId: (id: string) => void
  readonly afterUpdate: () => Promise<void>
}

export type FirstUnreadJumpView = {
  readonly direction: FirstUnreadDirection
  readonly targetMessageId: string | null
  readonly target: FirstUnreadTarget
}

/**
 * Layer-3 controller owning first-unread jump target resolution, floating button direction,
 * and stale-safe mount-and-reveal (including paging older history when evicted).
 * Holds no `$state` and performs no read-position mutations.
 */
export function createFirstUnreadJumpController(options: FirstUnreadJumpControllerOptions) {
  let activationToken = 0
  let destroyed = false
  let lastVisitKey: string | symbol | null = null
  let activeTicket: ViewportTicket | null = null
  let activeJumpVisitKey: string | symbol | null = null
  let inFlightLoad: { visitKey: string | symbol; promise: Promise<unknown> } | null = null
  let view: FirstUnreadJumpView = {
    direction: null,
    targetMessageId: null,
    target: { status: 'none' },
  }
  const listeners = new Set<() => void>()

  function notify(): void {
    listeners.forEach((listener) => listener())
  }

  function resolveCurrentTarget(): FirstUnreadTarget {
    return resolveFirstUnreadTarget({
      active: !destroyed && options.isActive(),
      anchor: options.getAnchor(),
      rows: options.getRows(),
      hasOlder: options.hasOlder(),
      retainedFloor: options.getRetainedFloor?.() ?? null,
    })
  }

  function cancel(): void {
    activationToken++
    activeJumpVisitKey = null
    const ticket = activeTicket
    activeTicket = null
    if (ticket) options.viewport.cancelNavigation(ticket)
  }

  function refresh(): FirstUnreadJumpView {
    const visitKey = options.getVisitKey()
    if (visitKey !== lastVisitKey) {
      lastVisitKey = visitKey
      cancel()
    }
    if (!options.isActive()) {
      cancel()
    }
    const target = resolveCurrentTarget()
    const direction = measureFirstUnreadDirection(
      options.getScrollEl(),
      target,
      options.getAllRowIds(),
      options.getMountedIds(),
    )
    const targetMessageId = target.status === 'retained' ? target.messageId : null
    if (
      view.direction !== direction ||
      view.targetMessageId !== targetMessageId ||
      view.target.status !== target.status
    ) {
      view = { direction, targetMessageId, target }
      notify()
    }
    return view
  }

  async function jump(): Promise<boolean> {
    if (destroyed || !options.isActive()) return false
    const visitKey = options.getVisitKey()
    if (visitKey === null) return false

    const initialTarget = resolveCurrentTarget()
    if (initialTarget.status === 'none') {
      refresh()
      return false
    }

    const token = ++activationToken
    const ticket = options.viewport.beginNavigation()
    activeTicket = ticket
    activeJumpVisitKey = visitKey
    const isCurrent = (): boolean =>
      !destroyed &&
      token === activationToken &&
      options.getVisitKey() === visitKey &&
      options.isActive() &&
      options.viewport.isCurrent(ticket)

    try {
      let target: FirstUnreadTarget = initialTarget
      while (target.status === 'evicted') {
        if (!isCurrent()) return false
        const prevRows = options.getRows()
        const prevMinSeq = prevRows[0]?.created_seq ?? null
        const prevCount = prevRows.length
        const prevFloor = options.getRetainedFloor?.() ?? prevMinSeq
        options.captureAnchor()
        try {
          let loadPromise: Promise<unknown>
          if (inFlightLoad && inFlightLoad.visitKey === visitKey) {
            loadPromise = inFlightLoad.promise
          } else {
            const loadVisitKey = visitKey
            const shouldPublishError = (): boolean =>
              !destroyed &&
              activeJumpVisitKey === loadVisitKey &&
              options.getVisitKey() === loadVisitKey &&
              options.isActive() &&
              activeTicket !== null &&
              options.viewport.isCurrent(activeTicket)
            loadPromise = Promise.resolve(
              options.loadOlder({ shouldPublishError, joinInFlight: true }),
            )
            const entry = { visitKey: loadVisitKey, promise: loadPromise }
            inFlightLoad = entry
            void loadPromise.finally(() => {
              if (inFlightLoad === entry) inFlightLoad = null
            })
          }
          await loadPromise
        } catch {
          return false
        }
        await options.afterUpdate()
        if (!isCurrent()) return false
        if (options.hasOlderError()) {
          refresh()
          return false
        }
        target = resolveCurrentTarget()
        if (target.status !== 'evicted') break
        const nextRows = options.getRows()
        const nextMinSeq = nextRows[0]?.created_seq ?? null
        const nextFloor = options.getRetainedFloor?.() ?? nextMinSeq
        if (nextMinSeq === prevMinSeq && nextRows.length === prevCount && nextFloor === prevFloor) {
          refresh()
          return false
        }
      }

      if (!isCurrent()) return false
      if (target.status !== 'retained') {
        refresh()
        return false
      }

      options.setActiveRowId(target.messageId)
      await options.afterUpdate()
      if (!isCurrent()) return false

      await options.getRowWindow()?.reveal(target.messageId, true, 'marker', ticket)
      if (!isCurrent()) return false

      refresh()
      return true
    } finally {
      if (activeTicket === ticket) activeTicket = null
      if (token === activationToken) activeJumpVisitKey = null
    }
  }

  function destroy(): void {
    destroyed = true
    cancel()
    listeners.clear()
  }

  return {
    get(): FirstUnreadJumpView {
      return view
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
    jump,
    cancel,
    destroy,
  }
}

export type FirstUnreadJumpController = ReturnType<typeof createFirstUnreadJumpController>
