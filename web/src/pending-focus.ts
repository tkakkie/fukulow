import {
  focusIfVisible,
  focusTarget,
  type FocusableTarget,
  type VisibleFocusableTarget,
} from './focus-management'

export type FocusDocument = {
  readonly activeElement?: unknown
  readonly body?: unknown
  readonly documentElement?: unknown
  addEventListener?: (type: string, listener: (event: { target?: unknown }) => void, capture?: boolean) => void
  removeEventListener?: (type: string, listener: (event: { target?: unknown }) => void, capture?: boolean) => void
}

export type PendingFocusCandidate =
  | FocusableTarget
  | null
  | undefined
  | (() => FocusableTarget | null | undefined)

export type PendingFocusOptions = {
  getDoc?: () => FocusDocument | null
  cancelOnPointerDown?: boolean
  requireVisible?: boolean
  onUserCancel?: () => void
}

export function defaultFocusDocument(): FocusDocument | null {
  return typeof document !== 'undefined' ? (document as unknown as FocusDocument) : null
}

/**
 * Returns true when `active` is absent, reset to `body`/`documentElement`, or disconnected from the DOM.
 * Used to distinguish DOM teardown/reset from an intentional user focus move (`docs/ui.md` §2, §5).
 */
export function isResetOrDisconnectedActive(
  active: unknown,
  doc: FocusDocument | null = defaultFocusDocument(),
): boolean {
  if (!active) return true
  if (doc && (active === doc.body || active === doc.documentElement)) return true
  if (
    typeof active === 'object' &&
    'isConnected' in active &&
    (active as { isConnected?: boolean }).isConnected === false
  ) {
    return true
  }
  return false
}

/**
 * Tracks a deferred focus restoration across async renders/writes (`docs/ui.md` §2, §5):
 * cancels immediately if the user moves focus elsewhere (or clicks elsewhere when `cancelOnPointerDown`
 * is enabled), ignores focus resets to `body`/`documentElement` or disconnected nodes, and applies
 * focus to the first eligible candidate or fallback while guarding against self-cancellation.
 */
export function createPendingFocus(options: PendingFocusOptions = {}) {
  const getDoc = options.getDoc ?? defaultFocusDocument
  const cancelOnPointerDown = options.cancelOnPointerDown ?? false
  const requireVisible = options.requireVisible ?? false

  let activeToken: number | null = null
  let nextToken = 1
  let allowedActive = new Set<unknown>()
  let applyingFocus = false
  let attachedDoc: FocusDocument | null = null
  let destroyed = false

  const detachListeners = () => {
    if (attachedDoc?.removeEventListener) {
      attachedDoc.removeEventListener('focusin', onFocusIn, true)
      if (cancelOnPointerDown) {
        attachedDoc.removeEventListener('pointerdown', onPointerDown, true)
      }
    }
    attachedDoc = null
  }

  const clear = () => {
    detachListeners()
    activeToken = null
    allowedActive.clear()
  }

  const onFocusIn = (event: { target?: unknown }) => {
    if (activeToken === null || applyingFocus) return
    const doc = getDoc()
    const target = event.target
    if (isResetOrDisconnectedActive(target, doc) || allowedActive.has(target)) return
    clear()
    options.onUserCancel?.()
  }

  const onPointerDown = () => {
    if (activeToken === null) return
    clear()
    options.onUserCancel?.()
  }

  const focusOne = (target: FocusableTarget | null | undefined): boolean => {
    if (!target) return false
    applyingFocus = true
    try {
      if (requireVisible && 'getClientRects' in target) {
        return focusIfVisible(target as VisibleFocusableTarget)
      }
      return focusTarget(target)
    } finally {
      applyingFocus = false
    }
  }

  const isActive = (token?: number): boolean => {
    if (destroyed || activeToken === null) return false
    return token === undefined ? true : activeToken === token
  }

  const hasUserMovedFocus = (token?: number): boolean => {
    if (!isActive(token)) return true
    const doc = getDoc()
    if (!doc) return false
    const active = doc.activeElement
    if (isResetOrDisconnectedActive(active, doc)) return false
    return !allowedActive.has(active)
  }

  return {
    begin(extraAllowed?: readonly unknown[]): number {
      clear()
      if (destroyed) return 0
      const doc = getDoc()
      const token = nextToken++
      activeToken = token
      allowedActive = new Set<unknown>([doc?.activeElement ?? null])
      if (extraAllowed) {
        for (const el of extraAllowed) {
          allowedActive.add(el)
        }
      }
      if (doc?.addEventListener) {
        doc.addEventListener('focusin', onFocusIn, true)
        if (cancelOnPointerDown) {
          doc.addEventListener('pointerdown', onPointerDown, true)
        }
        attachedDoc = doc
      }
      return token
    },

    allow(el: unknown, token?: number): void {
      if (!isActive(token)) return
      if (el !== null && el !== undefined) {
        allowedActive.add(el)
      }
    },

    isActive,
    hasUserMovedFocus,

    apply(
      candidates: readonly PendingFocusCandidate[],
      applyOptions?: {
        token?: number
        fallback?: readonly PendingFocusCandidate[]
        keepPendingOnMiss?: boolean
      },
    ): boolean {
      if (!isActive(applyOptions?.token)) return false
      if (hasUserMovedFocus(applyOptions?.token)) {
        clear()
        options.onUserCancel?.()
        return false
      }
      const list = applyOptions?.fallback ? [...candidates, ...applyOptions.fallback] : candidates
      for (const candidate of list) {
        const target = typeof candidate === 'function' ? candidate() : candidate
        if (focusOne(target)) {
          clear()
          return true
        }
      }
      if (!applyOptions?.keepPendingOnMiss) {
        clear()
      }
      return false
    },

    cancel(): void {
      clear()
    },

    destroy(): void {
      destroyed = true
      clear()
    },
  }
}
