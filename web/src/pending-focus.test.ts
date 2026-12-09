import { describe, expect, it, vi } from 'vitest'
import type { VisibleFocusableTarget } from './focus-management'
import {
  createPendingFocus,
  isResetOrDisconnectedActive,
  type FocusDocument,
} from './pending-focus'

describe('pending-focus: deferred focus restoration and user-move cancellation (docs/ui.md §2, §5)', () => {
  it('createPendingFocus applies focus to the first matching candidate and falls back when earlier candidates are ineligible', () => {
    const body = {}
    const documentElement = {}
    let activeElement: unknown = body
    const listeners = new Map<string, Set<(event: { target?: unknown }) => void>>()
    const fakeDoc: FocusDocument = {
      get activeElement() {
        return activeElement
      },
      body,
      documentElement,
      addEventListener(type, listener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      },
    }
    const emit = (type: string, target?: unknown) => {
      for (const l of listeners.get(type) ?? []) l({ target })
    }
    const makeTarget = (extra: Partial<VisibleFocusableTarget> = {}) => {
      const el: VisibleFocusableTarget = {
        isConnected: true,
        focus: vi.fn(() => {
          activeElement = el
          emit('focusin', el)
        }),
        ...extra,
      }
      return el
    }

    const onUserCancel = vi.fn()
    const pending = createPendingFocus({ getDoc: () => fakeDoc, requireVisible: true, onUserCancel })

    // 1. Skips null, disconnected, disabled, and zero-rect hidden candidates; focuses first visible match
    const disconnected = makeTarget({ isConnected: false, getClientRects: () => [{ width: 40, height: 20 }] })
    const disabled = makeTarget({ disabled: true, getClientRects: () => [{ width: 40, height: 20 }] })
    const hidden = makeTarget({ getClientRects: () => [] })
    const match = makeTarget({ getClientRects: () => [{ width: 40, height: 20 }] })
    const later = makeTarget({ getClientRects: () => [{ width: 40, height: 20 }] })
    const fallback = makeTarget({ getClientRects: () => [{ width: 40, height: 20 }] })

    const token1 = pending.begin()
    expect(pending.isActive(token1)).toBe(true)
    expect(
      pending.apply([null, () => disconnected, disabled, hidden, () => match, later], {
        token: token1,
        fallback: [fallback],
      }),
    ).toBe(true)
    expect(disconnected.focus).not.toHaveBeenCalled()
    expect(disabled.focus).not.toHaveBeenCalled()
    expect(hidden.focus).not.toHaveBeenCalled()
    expect(match.focus).toHaveBeenCalledOnce()
    expect(later.focus).not.toHaveBeenCalled()
    expect(fallback.focus).not.toHaveBeenCalled()
    expect(onUserCancel).not.toHaveBeenCalled()
    expect(pending.isActive()).toBe(false)
    expect(listeners.get('focusin')?.size ?? 0).toBe(0)

    // 2. Falls back when all primary candidates fail
    const token2 = pending.begin()
    expect(
      pending.apply([null, disconnected, disabled, hidden], {
        token: token2,
        fallback: [null, fallback],
      }),
    ).toBe(true)
    expect(fallback.focus).toHaveBeenCalledOnce()
    expect(pending.isActive()).toBe(false)
  })

  it('createPendingFocus cancels on user focus move or pointerdown and ignores reset/disconnected active elements', () => {
    const body = {}
    const documentElement = {}
    let activeElement: unknown = body
    const listeners = new Map<string, Set<(event: { target?: unknown }) => void>>()
    const fakeDoc: FocusDocument = {
      get activeElement() {
        return activeElement
      },
      body,
      documentElement,
      addEventListener(type, listener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      },
    }
    const emit = (type: string, target?: unknown) => {
      for (const l of listeners.get(type) ?? []) l({ target })
    }

    expect(isResetOrDisconnectedActive(null, fakeDoc)).toBe(true)
    expect(isResetOrDisconnectedActive(body, fakeDoc)).toBe(true)
    expect(isResetOrDisconnectedActive(documentElement, fakeDoc)).toBe(true)
    expect(isResetOrDisconnectedActive({ isConnected: false }, fakeDoc)).toBe(true)
    expect(isResetOrDisconnectedActive({ isConnected: true }, fakeDoc)).toBe(false)

    const onUserCancel = vi.fn()
    const pending = createPendingFocus({ getDoc: () => fakeDoc, cancelOnPointerDown: true, onUserCancel })
    const opener = { isConnected: true, focus: vi.fn() }
    const allowedExtra = { isConnected: true, focus: vi.fn() }
    const otherControl = { isConnected: true, focus: vi.fn() }
    const target = { isConnected: true, focus: vi.fn() }

    // 1. Focus reset to body / documentElement / disconnected node or allowed element does NOT cancel
    activeElement = opener
    const token1 = pending.begin([allowedExtra])
    activeElement = body
    emit('focusin', body)
    emit('focusin', documentElement)
    emit('focusin', { isConnected: false })
    emit('focusin', allowedExtra)
    expect(pending.isActive(token1)).toBe(true)
    expect(pending.hasUserMovedFocus(token1)).toBe(false)
    expect(onUserCancel).not.toHaveBeenCalled()

    // 2. focusin to another connected element cancels immediately and detaches listeners
    activeElement = otherControl
    emit('focusin', otherControl)
    expect(pending.isActive(token1)).toBe(false)
    expect(onUserCancel).toHaveBeenCalledTimes(1)
    expect(listeners.get('focusin')?.size ?? 0).toBe(0)
    expect(listeners.get('pointerdown')?.size ?? 0).toBe(0)
    expect(pending.apply([target], { token: token1 })).toBe(false)
    expect(target.focus).not.toHaveBeenCalled()

    // 3. pointerdown cancels even if activeElement falls back to body
    activeElement = opener
    const token2 = pending.begin()
    emit('pointerdown')
    activeElement = body
    expect(pending.isActive(token2)).toBe(false)
    expect(onUserCancel).toHaveBeenCalledTimes(2)
    expect(pending.apply([target], { token: token2 })).toBe(false)
    expect(target.focus).not.toHaveBeenCalled()

    // 4. activeElement moved without focusin is also caught on apply()
    activeElement = opener
    const token3 = pending.begin()
    activeElement = otherControl
    expect(pending.hasUserMovedFocus(token3)).toBe(true)
    expect(pending.apply([target], { token: token3 })).toBe(false)
    expect(target.focus).not.toHaveBeenCalled()
    expect(onUserCancel).toHaveBeenCalledTimes(3)
    expect(pending.isActive()).toBe(false)

    // 5. A disconnected activeElement (no focusin) at apply() is a reset, not a user move: the candidate gets focus
    activeElement = opener
    const token4 = pending.begin()
    activeElement = { isConnected: false }
    expect(pending.hasUserMovedFocus(token4)).toBe(false)
    expect(pending.apply([target], { token: token4 })).toBe(true)
    expect(target.focus).toHaveBeenCalledOnce()
    expect(onUserCancel).toHaveBeenCalledTimes(3)
  })

  it('createPendingFocus does nothing after cancel/reset, destroy/disconnect, or when all targets are disconnected', () => {
    const body = {}
    const listeners = new Map<string, Set<(event: { target?: unknown }) => void>>()
    const fakeDoc: FocusDocument = {
      activeElement: body,
      body,
      addEventListener(type, listener) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
      },
      removeEventListener(type, listener) {
        listeners.get(type)?.delete(listener)
      },
    }

    const pending = createPendingFocus({ getDoc: () => fakeDoc, cancelOnPointerDown: true })
    const target = { isConnected: true, focus: vi.fn() }
    const disconnectedCandidate = { isConnected: false, focus: vi.fn() }
    const disconnectedFallback = { isConnected: false, focus: vi.fn() }

    // 1. All candidates and fallbacks disconnected -> focuses nothing and clears pending
    const t1 = pending.begin()
    expect(pending.apply([disconnectedCandidate], { token: t1, fallback: [disconnectedFallback] })).toBe(false)
    expect(disconnectedCandidate.focus).not.toHaveBeenCalled()
    expect(disconnectedFallback.focus).not.toHaveBeenCalled()
    expect(pending.isActive()).toBe(false)

    // 2. After cancel() (reset), apply does nothing and listeners are removed
    const t2 = pending.begin()
    pending.cancel()
    expect(pending.isActive(t2)).toBe(false)
    expect(listeners.get('focusin')?.size ?? 0).toBe(0)
    expect(listeners.get('pointerdown')?.size ?? 0).toBe(0)
    expect(pending.apply([target], { token: t2 })).toBe(false)
    expect(target.focus).not.toHaveBeenCalled()

    // 3. Stale token after a newer begin() does nothing
    const t3 = pending.begin()
    const t4 = pending.begin()
    expect(pending.apply([target], { token: t3 })).toBe(false)
    expect(target.focus).not.toHaveBeenCalled()
    expect(pending.isActive(t4)).toBe(true)

    // 4. After destroy() (unmount/disconnect), apply and subsequent begin do nothing
    pending.destroy()
    expect(pending.isActive()).toBe(false)
    expect(listeners.get('focusin')?.size ?? 0).toBe(0)
    expect(listeners.get('pointerdown')?.size ?? 0).toBe(0)
    expect(pending.apply([target], { token: t4 })).toBe(false)
    const t5 = pending.begin()
    expect(t5).toBe(0)
    expect(pending.isActive()).toBe(false)
    expect(pending.apply([target])).toBe(false)
    expect(target.focus).not.toHaveBeenCalled()
  })
})
