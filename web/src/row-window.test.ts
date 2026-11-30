import { afterEach, expect, it, vi } from 'vitest'
import { createRowWindow, rowRange } from './row-window'

afterEach(() => vi.unstubAllGlobals())

it('windows ten thousand variable-height rows with overscan at both ends', () => {
  const offsets = [0]
  for (let i = 0; i < 10000; i++) offsets.push(offsets.at(-1)! + (i % 2 ? 80 : 140))
  for (const top of [0, 10000, 500000, offsets.at(-1)! - 600]) {
    const range = rowRange(offsets, top, 600)
    expect(range.end - range.start).toBeLessThan(25)
    expect(range.top + range.bottom + offsets[range.end] - offsets[range.start]).toBe(offsets.at(-1))
    expect(offsets[range.start]).toBeLessThanOrEqual(top)
    expect(offsets[range.end]).toBeGreaterThanOrEqual(top + 600)
  }
})

it('keeps one observer with per-row attach detach and preserves an anchor across prepending and trimming', () => {
  const observe = vi.fn(), unobserve = vi.fn(), disconnect = vi.fn(), constructed = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    constructor() { constructed() }
    observe = observe; unobserve = unobserve; disconnect = disconnect
  })
  vi.stubGlobal('document', { activeElement: null })
  const update = vi.fn(), lost = vi.fn(), root = { scrollTop: 0, clientHeight: 600, offsetTop: 0,
    addEventListener() {}, removeEventListener() {} } as unknown as HTMLElement
  const controller = createRowWindow(update, vi.fn(), lost)
  const ids = Array.from({ length: 400 }, (_, i) => String(i + 100))
  controller.setRows(ids)
  const close = controller.connect(root, { offsetTop: 0 } as HTMLElement)
  const focus = new Map<string, () => void>()
  const node = { contains: () => false, addEventListener: (event: string, handler: () => void) => focus.set(event, handler),
    removeEventListener() {} } as unknown as HTMLElement
  const row = controller.attach(node, '200')
  controller.reveal('200')
  const top = root.scrollTop
  controller.setRows(['99', ...ids].slice(0, 400))
  expect(root.scrollTop).toBe(top + 116)
  controller.setRows(ids)
  expect(root.scrollTop).toBe(top)
  expect(constructed).toHaveBeenCalledTimes(1)
  expect(observe).toHaveBeenCalledWith(node)
  focus.get('focusin')!()
  row.destroy(); expect(unobserve).toHaveBeenCalledWith(node)
  expect(lost).toHaveBeenCalledTimes(1)
  close(); expect(disconnect).toHaveBeenCalledTimes(1)
})

it('does not jump scrollTop past content above the list when ResizeObserver measures top rows at scrollTop 0', () => {
  let onResize: ((entries: ResizeObserverEntry[]) => void) | undefined
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: (entries: ResizeObserverEntry[]) => void) { onResize = cb }
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  vi.stubGlobal('document', { activeElement: null })
  const root = { scrollTop: 0, clientHeight: 600, offsetTop: 0,
    addEventListener() {}, removeEventListener() {} } as unknown as HTMLElement
  const controller = createRowWindow(vi.fn(), vi.fn(), vi.fn())
  controller.setRows(['m1', 'm2', 'm3'])
  const close = controller.connect(root, { offsetTop: 48 } as HTMLElement)
  const target = { dataset: { windowId: 'm1' } } as unknown as HTMLElement
  onResize!([{ target, borderBoxSize: [{ blockSize: 72 }], contentRect: { height: 72 } } as unknown as ResizeObserverEntry])
  expect(root.scrollTop).toBe(0)
  root.scrollTop = 12
  onResize!([{ target, borderBoxSize: [{ blockSize: 80 }], contentRect: { height: 80 } } as unknown as ResizeObserverEntry])
  expect(root.scrollTop).toBe(12)
  close()
})

it('keeps a focused row inside range across a large prepend when scrollTop clamps to current DOM bounds (#1253)', () => {
  vi.stubGlobal('document', { activeElement: null })
  let currentRange = { start: 0, end: 1, top: 0, bottom: 0 }
  let committedHeight = 116
  let scrollTopValue = 0
  let scrollWrites = 0
  const root = {
    clientHeight: 600,
    offsetTop: 0,
    get scrollTop() { return scrollTopValue },
    set scrollTop(value: number) {
      scrollWrites++
      const maxScrollTop = Math.max(0, committedHeight - 600)
      scrollTopValue = Math.max(0, Math.min(value, maxScrollTop))
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement
  const lost = vi.fn()
  const controller = createRowWindow(next => { currentRange = next }, vi.fn(), lost)
  controller.setRows(['m50'], { deferScroll: true })
  const close = controller.connect(root, { offsetTop: 0 } as HTMLElement)
  controller.commitScroll()

  const focusHandlers = new Map<string, () => void>()
  const node = {
    contains: () => false,
    addEventListener: (event: string, handler: () => void) => focusHandlers.set(event, handler),
    removeEventListener() {},
  } as unknown as HTMLElement
  const attached = controller.attach(node, 'm50')
  focusHandlers.get('focusin')!()
  scrollWrites = 0

  // Prepend 49 rows before m50 while the DOM still only has 1 row (maxScrollTop === 0).
  const expanded = Array.from({ length: 50 }, (_, i) => `m${i + 1}`)
  controller.setRows(expanded, { deferScroll: true })
  // Must not write scrollTop against the old DOM bounds before the list grows.
  expect(scrollWrites).toBe(0)
  // Range must already include m50 (index 49) before Svelte diffs {#each}.
  expect(currentRange.start).toBeLessThanOrEqual(49)
  expect(currentRange.end).toBeGreaterThan(49)

  // Commit the new DOM height (spacers + mounted rows), then apply deferred scrollTop.
  committedHeight = currentRange.top + (currentRange.end - currentRange.start) * 116 + currentRange.bottom
  controller.commitScroll()
  expect(scrollWrites).toBe(1)
  expect(scrollTopValue).toBe(committedHeight - 600)
  expect(currentRange.start).toBeLessThanOrEqual(49)
  expect(currentRange.end).toBeGreaterThan(49)
  expect(lost).not.toHaveBeenCalled()

  attached.destroy()
  close()
})
