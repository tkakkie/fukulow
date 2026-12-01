import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createRowWindow } from './row-window'
import { viewportFixture } from './viewport-test-helpers'
import type { ViewportRowCause } from './viewport-controller'
import { deferred } from './unread-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('follows mixed batches but holds canceled sends alone', async () => {
  for (const source of ['publication', 'resize']) {
    for (const mixed of [false, true]) {
      const { controller, root, element, emit, wheel, addChild } = viewportFixture()
      let resize: ResizeObserverCallback | undefined
      vi.stubGlobal('ResizeObserver', class {
        constructor(callback: ResizeObserverCallback) { resize = callback }
        observe() {}
        disconnect() {}
      })
      const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
        get: () => controller,
        afterUpdate: async () => {},
      })
      const ids = Array.from({ length: 12 }, (_, i) => String(i))
      rows.setRows(ids)
      rows.connect(element, element)
      await vi.advanceTimersByTimeAsync(32)

      root.scrollTop = 800
      emit('scroll')
      const pendingSend = controller.beginSend()
      wheel()
      root.scrollTop = 799
      emit('scroll')
      expect(controller.pinned).toBe(true)
      const send: ViewportRowCause = { kind: 'send', send: pendingSend, pending: false }
      const causes = new Map<string, ViewportRowCause>([['mine', send], ['other', { kind: 'live' }]])

      if (source === 'publication') {
        const pendingCauses = new Map<string, ViewportRowCause>([['pending:mine', { ...send, pending: true }]])
        rows.setRows([...ids, 'pending:mine'], { causes: pendingCauses })
        await vi.advanceTimersByTimeAsync(32)
        expect(root.scrollTop).toBe(799)

        rows.setRows(mixed ? [...ids, 'mine', 'other'] : [...ids, 'mine'], { causes })
        root.scrollHeight += 40
      } else {
        rows.setRows([...ids, 'mine', 'other'])
        await vi.advanceTimersByTimeAsync(32)
        root.scrollTop = 799
        emit('scroll')
        rows.setRows([...ids, 'mine', 'other'], { causes })
        const entries = (mixed ? ['mine', 'other'] : ['mine']).map(id => {
          const node = addChild()
          node.dataset.windowId = id
          rows.attach(node as unknown as HTMLElement, id)
          return { target: node, borderBoxSize: [{ blockSize: 150 }] } as unknown as ResizeObserverEntry
        })
        resize?.(entries, {} as ResizeObserver)
        root.scrollHeight += 40
      }
      await vi.advanceTimersByTimeAsync(48)
      expect(root.scrollTop, `${source}, mixed=${mixed}`).toBe(mixed ? 840 : 799)
    }
  }
})

it('drops a deferred virtual-window offset after newer input', async () => {
  const { controller, root, element, wheel, emit } = viewportFixture()
  const layout = deferred<void>()
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
    get: () => controller,
    afterUpdate: () => layout.promise,
  })
  rows.setRows(Array.from({ length: 10 }, (_, i) => String(i)))
  rows.connect(element, element)
  rows.setRows(['older', ...Array.from({ length: 10 }, (_, i) => String(i))])
  wheel()
  root.scrollTop = 180
  emit('scroll')
  layout.resolve()
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(180)
  expect(root.scrollTo).not.toHaveBeenCalled()
})

it('renders a pending-only addition without starting a bottom follow', async () => {
  const { controller, root, element, emit } = viewportFixture()
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
    get: () => controller,
    afterUpdate: async () => {},
  })
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  rows.setRows(ids)
  rows.connect(element, element)
  await vi.advanceTimersByTimeAsync(32)
  root.scrollTop = 799
  emit('scroll')
  const causes = new Map<string, ViewportRowCause>([
    ['pending:mine', { kind: 'send', send: controller.beginSend(), pending: true }],
  ])
  rows.setRows([...ids, 'pending:mine'], { causes })
  root.scrollHeight += 40
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(799)
})

it('commits only the latest pending virtual layout', async () => {
  const { controller, root, element } = viewportFixture()
  const first = deferred<void>()
  const latest = deferred<void>()
  const afterUpdate = vi.fn(async () => {})
  afterUpdate.mockImplementationOnce(async () => {})
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => latest.promise)
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, { get: () => controller, afterUpdate })
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  rows.setRows(ids)
  rows.connect(element, element)
  await vi.advanceTimersByTimeAsync(32)
  rows.setRows(['older', ...ids])
  rows.setRows(['oldest', 'older', ...ids])
  first.resolve()
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo).not.toHaveBeenCalled()

  latest.resolve()
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(432)
  expect(root.scrollTo).toHaveBeenCalledTimes(1)
})

it.each([false, true])('carries a live arrival across pending layouts unless intent changes (changed=%s)', async changed => {
  const { controller, root, element, emit, wheel } = viewportFixture()
  const first = deferred<void>()
  const latest = deferred<void>()
  const afterUpdate = vi.fn(async () => {})
    .mockImplementationOnce(async () => {})
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => latest.promise)
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, { get: () => controller, afterUpdate })
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  rows.setRows(ids)
  rows.connect(element, element)
  await vi.advanceTimersByTimeAsync(32)
  root.scrollTop = 799
  emit('scroll')
  expect(controller.pinned).toBe(true)

  const send = controller.beginSend()
  send.dispose()
  const causes = new Map<string, ViewportRowCause>([
    ['other', { kind: 'live' }], ['mine', { kind: 'send', send, pending: false }],
  ])
  rows.setRows([...ids, 'other'], { causes })
  if (changed) wheel()
  rows.setRows([...ids, 'other', 'mine'], { causes })
  root.scrollHeight += 40
  first.resolve()
  await Promise.resolve()
  expect(root.scrollTo).not.toHaveBeenCalled()

  latest.resolve()
  await vi.advanceTimersByTimeAsync(48)
  expect(root.scrollTop).toBe(changed ? 799 : 840)
})

it.each(['same ticket', 'newer input', 'new visit'])('preserves hidden prepends only for the current viewport (%s)', async change => {
  const { controller, root, element, wheel } = viewportFixture()
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
    get: () => controller,
    afterUpdate: async () => {},
  })
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  rows.setRows(ids)
  rows.connect(element, element)
  await vi.advanceTimersByTimeAsync(32)

  controller.setDisplayed(false)
  rows.setRows(['older', ...ids])
  await vi.advanceTimersByTimeAsync(32)
  rows.setRows(['oldest', 'older', ...ids])
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo).not.toHaveBeenCalled()

  if (change === 'newer input') wheel()
  if (change === 'new visit') controller.setVisit(Symbol(), 'target')
  controller.setDisplayed(true)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo.mock.calls).toEqual(change === 'same ticket' ? [[{ top: 432, behavior: 'instant' }]] : [])
})

it('preserves the anchor when a full window trims a live row and adds only a canceled send', async () => {
  const { controller, root, element, emit, wheel } = viewportFixture()
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
    get: () => controller,
    afterUpdate: async () => {},
  })
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  rows.setRows(ids, { causes: new Map([['0', { kind: 'live' }]]) })
  rows.connect(element, element)
  await vi.advanceTimersByTimeAsync(32)
  root.scrollTop = 790
  emit('scroll')
  const send = controller.beginSend()
  wheel()
  expect(controller.pinned).toBe(true)

  rows.setRows([...ids.slice(1), 'mine'], { causes: new Map([['mine', { kind: 'send', send, pending: false }]]) })
  await vi.advanceTimersByTimeAsync(48)
  expect(root.scrollTop).toBe(674)
})

it('leaves placement to an already scheduled bottom jump', async () => {
  const { controller, root, element } = viewportFixture()
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
    get: () => controller,
    afterUpdate: async () => {},
  })
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  rows.setRows(ids)
  rows.connect(element, element)
  await vi.advanceTimersByTimeAsync(32)
  const approved = controller.beginSend().claimAdmission()!
  rows.setRows(['older', ...ids])
  controller.placeBottom(approved)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo.mock.calls).toEqual([[{ top: 800, behavior: 'instant' }]])
})

it('drops disposed send follow across render and frame boundaries unless a live arrival also follows', async () => {
  for (const afterRender of [false, true]) {
    for (const mixed of [false, true]) {
      const { controller, root, element, emit } = viewportFixture()
      const render = deferred<void>()
      let waiting = false
      const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
        get: () => controller,
        afterUpdate: async () => { if (waiting) await render.promise },
      })
      const ids = Array.from({ length: 12 }, (_, i) => String(i))
      rows.setRows(ids)
      rows.connect(element, element)
      await vi.advanceTimersByTimeAsync(32)
      root.scrollTop = 799
      emit('scroll')

      const send = controller.beginSend()
      const causes = new Map<string, ViewportRowCause>([
        ['mine', { kind: 'send', send, pending: false }], ['other', { kind: 'live' }],
      ])
      waiting = true
      rows.setRows(mixed ? [...ids, 'mine', 'other'] : [...ids, 'mine'], { causes })
      root.scrollHeight += 40
      if (afterRender) {
        render.resolve()
        await Promise.resolve()
        await Promise.resolve()
        expect(controller.placingBottom).toBe(true)
      }
      send.dispose()
      if (afterRender && !mixed) expect(vi.getTimerCount()).toBe(0)
      render.resolve()
      await vi.advanceTimersByTimeAsync(48)
      expect(root.scrollTop, `afterRender=${afterRender}, mixed=${mixed}`).toBe(mixed ? 840 : 799)
    }
  }
})

it.each([
  { source: 'confirmation', later: 'live arrival', top: 880 },
  { source: 'confirmation', later: 'live arrival then wheel', top: 760 },
  { source: 'confirmation', later: 'no arrival', top: 799 },
  { source: 'admission', later: 'live arrival', top: 880 },
  { source: 'admission', later: 'live arrival then wheel', top: 760 },
  { source: 'admission', later: 'no arrival', top: 799 },
  { source: 'admission', later: 'live arrival while unpinned', top: 200 },
])('disposes a scheduled $source follow after $later', async ({ source, later, top }) => {
  const { controller, root, element, emit, wheel, onGeometry } = viewportFixture()
  const rows = createRowWindow(vi.fn(), vi.fn(), vi.fn(), undefined, {
    get: () => controller,
    afterUpdate: () => Promise.resolve(),
  })
  const ids = Array.from({ length: 12 }, (_, i) => String(i))
  rows.setRows(ids)
  rows.connect(element, element)
  await vi.advanceTimersByTimeAsync(32)
  root.scrollTop = later === 'live arrival while unpinned' ? 200 : 799
  emit('scroll')

  const send = controller.beginSend()
  const causes = new Map<string, ViewportRowCause>([
    ['mine', { kind: 'send', send, pending: false }], ['other', { kind: 'live' }],
  ])
  const admission = source === 'admission' ? send.claimAdmission()! : null
  rows.setRows([...ids, 'mine'], { causes })
  root.scrollHeight += 40
  if (admission) expect(controller.placeBottom(admission)).toBe(true)
  await Promise.resolve()
  expect(controller.placingBottom).toBe(true)
  expect(vi.getTimerCount()).toBe(1)

  if (later !== 'no arrival') {
    rows.setRows([...ids, 'mine', 'other'], { causes })
    root.scrollHeight += 40
    await Promise.resolve()
  }
  expect(root.scrollTo).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(1)
  if (later === 'live arrival then wheel') {
    wheel()
    root.scrollTop = 760
    emit('scroll')
  }
  onGeometry.mockClear()
  send.dispose()
  expect(send.active).toBe(false)
  if (later !== 'live arrival') expect(vi.getTimerCount()).toBe(0)

  await vi.advanceTimersByTimeAsync(48)
  expect(root.scrollTop).toBe(top)
  expect(root.scrollTo.mock.calls).toEqual(later === 'live arrival' ? [[{ top, behavior: 'instant' }]] : [])
  expect(controller.placingBottom).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  if (later !== 'live arrival') expect(onGeometry).not.toHaveBeenCalled()
})
