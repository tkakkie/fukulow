// Shared DOM/WebSocket/rAF test harness helpers for first-paint scenario probe tests.
import { createHash } from 'node:crypto'
import { vi } from 'vitest'
import { MiniDocument, type MiniElement } from '../src/svelte-dom-test-helpers.ts'

export function md5Uuid(input: string): string {
  const h = createHash('md5').update(input).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export function withScenarioProbeGlobals<T>(
  initialPathname: string,
  fn: (ctx: {
    doc: MiniDocument
    win: Record<string, unknown>
    setPathname: (p: string) => void
    triggerMutation: () => void
    emitWsMessage: (payload: string) => void
    observerCalls: Array<{ options: MutationObserverInit }>
    flushRaf: () => number
  }) => T,
  options: { deferRaf?: boolean } = {},
): T {
  const doc = new MiniDocument()
  const mutationCallbacks: Array<() => void> = []
  const observerCalls: Array<{ options: MutationObserverInit }> = []
  const rafQueue: Array<() => void> = []
  const wsListeners: Array<(ev: { data: string }) => void> = []
  class FakeMutationObserver {
    private cb: () => void
    constructor(cb: () => void) {
      this.cb = cb
    }
    observe(_target: Node, init?: MutationObserverInit) {
      observerCalls.push({
        options: init
          ? { ...init, attributeFilter: init.attributeFilter ? [...init.attributeFilter] : undefined }
          : {},
      })
      if (!mutationCallbacks.includes(this.cb)) mutationCallbacks.push(this.cb)
    }
    disconnect() {}
  }
  class FakePerformanceObserver {
    observe() {}
    disconnect() {}
  }
  class FakeWebSocket {
    addEventListener(type: string, cb: (ev: { data: string }) => void) {
      if (type === 'message') wsListeners.push(cb)
    }
    send() {}
  }
  const locationObj = { origin: 'https://localhost', pathname: initialPathname }
  const historyObj = {
    pushState(_data: unknown, _unused: string, url?: string | URL | null) {
      if (typeof url === 'string') locationObj.pathname = url
    },
    replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
      if (typeof url === 'string') locationObj.pathname = url
    },
  }
  const win: Record<string, unknown> = {
    location: locationObj,
    history: historyObj,
    innerWidth: 1280,
    innerHeight: 800,
    fetch: vi.fn(async () => new Response('{}', { status: 200 })),
    WebSocket: FakeWebSocket,
    getComputedStyle: (el: MiniElement) => ({
      display: 'block',
      visibility: el.closest('.timeline-scroll--positioning, .topic-view__scroll--positioning') ? 'hidden' : 'visible',
    }),
  }
  const g = globalThis as Record<string, unknown>
  const saved = {
    window: g.window,
    document: g.document,
    MutationObserver: g.MutationObserver,
    PerformanceObserver: g.PerformanceObserver,
    requestAnimationFrame: g.requestAnimationFrame,
  }
  g.window = win
  g.document = doc
  g.MutationObserver = FakeMutationObserver
  g.PerformanceObserver = FakePerformanceObserver
  g.requestAnimationFrame = (cb: () => void) => {
    if (options.deferRaf) {
      rafQueue.push(cb)
      return rafQueue.length
    }
    cb()
    return 1
  }
  const flushRaf = () => {
    const pending = rafQueue.splice(0, rafQueue.length)
    for (const cb of pending) cb()
    return pending.length
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
  }
  try {
    const result = fn({
      doc,
      win,
      setPathname: (p: string) => {
        locationObj.pathname = p
      },
      triggerMutation: () => {
        for (const cb of mutationCallbacks) cb()
      },
      emitWsMessage: (payload: string) => {
        for (const cb of wsListeners) cb({ data: payload })
      },
      observerCalls,
      flushRaf,
    })
    if (result instanceof Promise) return result.finally(restore) as T
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}
