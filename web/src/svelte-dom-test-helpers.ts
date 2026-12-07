import { afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import {
  MiniComment,
  MiniDocument,
  MiniDocumentFragment,
  MiniElement,
  MiniNode,
  MiniText,
  queryAll,
  type MiniDomOptions,
} from './svelte-dom-test-nodes.ts'
import { MiniWindow } from './svelte-dom-test-window.ts'

export * from './svelte-dom-test-nodes.ts'
export * from './svelte-dom-test-window.ts'

export function buttonsByText(root: MiniNode, text: string): MiniElement[] {
  return queryAll(root, 'button').filter((b) => b.textContent.trim() === text)
}

const GLOBAL_KEYS = [
  'window',
  'document',
  'navigator',
  'Node',
  'Element',
  'HTMLElement',
  'HTMLButtonElement',
  'HTMLDialogElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLMediaElement',
  'Text',
  'Comment',
  'DocumentFragment',
  'MutationObserver',
  'CSS',
  'customElements',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const

const OBSERVER_GLOBAL_KEYS = ['ResizeObserver', 'IntersectionObserver'] as const

class StubObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function installGlobals(options: MiniDomOptions = {}): { doc: MiniDocument; win: MiniWindow; restore: () => void } {
  const keys = options.observers ? [...GLOBAL_KEYS, ...OBSERVER_GLOBAL_KEYS] : [...GLOBAL_KEYS]
  const savedGlobals = new Map<string, PropertyDescriptor | undefined>()
  for (const key of keys) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  const doc = new MiniDocument(options)
  const win = new MiniWindow(doc)
  let nextFrame = 0
  const frames = new Map<number, FrameRequestCallback>()
  const patches: Record<string, unknown> = {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = ++nextFrame
      frames.set(id, callback)
      queueMicrotask(() => {
        const frame = frames.get(id)
        frames.delete(id)
        frame?.(performance.now())
      })
      return id
    },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
    window: win,
    document: doc,
    navigator: { userAgent: 'node' },
    Node: MiniNode,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLButtonElement: MiniElement,
    HTMLDialogElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLMediaElement: class extends MiniElement {},
    Text: MiniText,
    Comment: MiniComment,
    DocumentFragment: MiniDocumentFragment,
    MutationObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    },
    CSS: { escape: (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '\\$&') },
    // Svelte 5.59.2 reads the registry for every element whose setters it caches; the app registers none.
    customElements: { get: () => undefined },
  }
  if (options.observers) {
    patches.ResizeObserver = StubObserver
    patches.IntersectionObserver = StubObserver
  }
  for (const [k, v] of Object.entries(patches)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true })
  }
  const restore = () => {
    frames.clear()
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  return { doc, win, restore }
}

export async function withMiniDom<T>(
  fn: (doc: MiniDocument, win: MiniWindow) => Promise<T>,
  options?: MiniDomOptions,
): Promise<T> {
  const { doc, win, restore } = installGlobals(options)
  try {
    return await fn(doc, win)
  } finally {
    restore()
  }
}

export interface MiniDomEnv {
  readonly doc: MiniDocument
  readonly win: MiniWindow
}

export function installMiniDom(options?: MiniDomOptions): MiniDomEnv {
  let doc!: MiniDocument
  let win!: MiniWindow
  let restore: (() => void) | null = null

  beforeAll(() => {
    const installed = installGlobals(options)
    doc = installed.doc
    win = installed.win
    restore = installed.restore
  })

  beforeEach(() => {
    doc.reset()
    win.reset()
  })

  afterAll(() => {
    restore?.()
    restore = null
  })

  afterEach(() => vi.useRealTimers())

  return {
    get doc() {
      return doc
    },
    get win() {
      return win
    },
  }
}
