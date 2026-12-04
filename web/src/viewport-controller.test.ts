import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { viewportFixture } from './viewport-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps Search and position after post-submit scroll', async () => {
  const { controller, root, wheel, emit, visit } = viewportFixture()
  const send = controller.beginSend()
  const submitted = send.submitted
  expect(controller.beginSend().submitted).toEqual(submitted)
  expect(controller.write(submitted, 799)).toBe(true)
  wheel()
  root.scrollTop -= 0.5
  emit('scroll')
  const anchor = root.scrollTop

  expect(send.claimAdmission()).toBeNull()
  expect(controller.pinned).toBe(true)
  expect(controller.snapshot().visit).toBe(visit)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(anchor)
  expect(root.scrollTo).toHaveBeenCalledTimes(1)
})

it('keeps pin and remeasures a later browser clamp', async () => {
  const { controller, root, emit, onGeometry } = viewportFixture()
  const send = controller.beginSend()
  const other = controller.beginSend()
  const ticket = send.claimAdmission()!
  expect(send.claimAdmission()).toBeNull()
  expect(other.claimAdmission()).toBeNull()
  expect(controller.placeBottom(controller.snapshot())).toBe(false)
  emit('scroll')
  expect(controller.pinned).toBe(true)
  expect(controller.placeBottom(ticket)).toBe(true)
  expect(root.scrollTo).not.toHaveBeenCalled()

  // Row growth before the frame and a later clamp happen under the same logical placement.
  root.scrollHeight = 1200
  await vi.advanceTimersByTimeAsync(16)
  expect(root.scrollTop).toBe(1000)
  root.scrollHeight = 1300
  root.scrollTop = 990
  emit('scroll')
  expect(onGeometry).toHaveBeenLastCalledWith(expect.anything(), 'program')
  expect(controller.pinned).toBe(true)
  expect(controller.isCurrent(ticket)).toBe(true)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(1100)
  expect(root.scrollTo.mock.calls).toEqual([[{ top: 1000, behavior: 'instant' }], [{ top: 1100, behavior: 'instant' }]])

  root.scrollTop = 800
  emit('scroll')
  expect(onGeometry).toHaveBeenLastCalledWith(expect.anything(), 'geometry')
  expect(controller.isCurrent(ticket)).toBe(true)
  expect(controller.pinned).toBe(false)
  expect(controller.placeBottom(ticket)).toBe(false)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(800)
})

it('lets later input cancel bottom before its first write or a correction', async () => {
  for (const writeFirst of [false, true]) {
    const { controller, root, wheel, emit } = viewportFixture()
    const ticket = controller.beginSend().claimAdmission()!
    controller.placeBottom(ticket)
    if (writeFirst) {
      await vi.advanceTimersByTimeAsync(16)
      root.scrollHeight += 80
    }
    wheel()
    root.scrollTop -= 0.5
    emit('scroll')
    const anchor = root.scrollTop
    await vi.advanceTimersByTimeAsync(32)
    expect(root.scrollTop).toBe(anchor)
    expect(root.scrollTo).toHaveBeenCalledTimes(writeFirst ? 1 : 0)
    expect(controller.pinned).toBe(false)
  }
})

it('fences commits by all viewport generations', async () => {
  const { controller, root, element, detach, wheel, visit } = viewportFixture()
  const ticket = controller.snapshot()
  for (const field of [
    { element: ticket.element + 1 }, { visit: Symbol() }, { target: 'other' }, { intent: ticket.intent + 1 },
  ]) {
    const stale = { ...ticket, ...field }
    expect(controller.beginLayout(stale)).toBe(false)
    expect(controller.write(stale, 10)).toBe(false)
    expect(controller.placeBottom(stale)).toBe(false)
  }
  controller.placeBottom(ticket)
  controller.setVisit(Symbol('same hit'), 'target')
  expect(controller.isCurrent(ticket)).toBe(false)
  const next = controller.snapshot()
  controller.placeBottom(next)
  controller.attach(element)
  detach() // A disposer from the previous attachment cannot detach the replacement.
  expect(controller.isCurrent(controller.snapshot())).toBe(true)
  expect(controller.isCurrent(next)).toBe(false)
  wheel()
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo).not.toHaveBeenCalled()
  expect(controller.snapshot().visit).not.toBe(visit)
})

it('defers bottom writes while hidden and resumes with the current layout', async () => {
  const { controller, root } = viewportFixture()
  controller.placeBottom(controller.snapshot())
  controller.setDisplayed(false)
  expect(controller.write(controller.snapshot(), 20)).toBe(false)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo).not.toHaveBeenCalled()
  root.scrollHeight = 1500
  controller.setDisplayed(true)
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(1300)
})

it('keeps the first Unread placement when initial row measurement queued a bottom correction', async () => {
  const { controller, root, emit } = viewportFixture()
  root.scrollTop = 800
  emit('scroll')
  const ticket = controller.snapshot()
  expect(controller.planBatchFollow([{ kind: 'layout' }])?.(ticket)).toBe(true)
  expect(controller.placeFirstUnread(ticket, 125)).toBe(true)
  expect(controller.pinned).toBe(false)
  expect(controller.planBatchFollow([{ kind: 'layout' }])).toBeUndefined()

  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTop).toBe(125)
  expect(root.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 125, behavior: 'instant' })
})

it('takes only actionable wheel keyboard and touch input owned by the viewport', () => {
  const { controller, root, emit, addChild } = viewportFixture()
  const nested = addChild()
  nested.overflowY = 'auto'
  const editable = addChild()
  editable.isContentEditable = true
  const before = controller.snapshot()
  emit('wheel', { deltaX: 20, deltaY: 1 })
  emit('wheel', { deltaX: 0, deltaY: 20, ctrlKey: true })
  emit('wheel', { deltaX: 0, deltaY: 20 }, [nested, root])
  emit('keydown', { key: 'PageDown' }, [editable, root])
  emit('keydown', { key: 'PageDown', isComposing: true })
  emit('keydown', { key: 'PageDown', shiftKey: true })
  emit('keydown', { key: 'PageDown', defaultPrevented: true })
  root.scrollTop = 0
  emit('wheel', { deltaX: 0, deltaY: -1 })
  emit('touchstart', { touches: [{ identifier: 1, clientX: 10, clientY: 20 }] })
  emit('touchmove', { touches: [{ identifier: 1, clientX: 40, clientY: 19 }] })
  expect(controller.isCurrent(before)).toBe(true)

  emit('wheel', { deltaX: 0, deltaY: 0.5 })
  expect(controller.isCurrent(before)).toBe(false)
  const afterWheel = controller.snapshot()
  emit('keydown', { key: 'PageDown' })
  expect(controller.isCurrent(afterWheel)).toBe(false)
  const afterKey = controller.snapshot()
  emit('touchmove', { touches: [{ identifier: 1, clientX: 40, clientY: 18 }] })
  expect(controller.isCurrent(afterKey)).toBe(false)

  const afterTouch = controller.snapshot()
  emit('touchcancel')
  emit('touchmove', { touches: [{ identifier: 1, clientX: 40, clientY: 16 }] })
  expect(controller.isCurrent(afterTouch)).toBe(true)
})

it('takes classic gutter intent before movement', () => {
  for (const left of [false, true]) {
    const { controller, root, emit, pointer, onGeometry } = viewportFixture()
    root.clientLeft = left ? 17 : 2
    const send = controller.beginSend()
    const ticket = send.submitted
    const gutterX = left ? 19 : 322
    pointer(left ? 11 : 328)
    pointer(100)
    pointer(gutterX, 224) // Horizontal scrollbar or corner.
    expect(controller.isCurrent(ticket)).toBe(true)
    pointer(gutterX)
    expect(send.claimAdmission()).toBeNull()
    const afterDown = controller.snapshot()
    root.scrollTop++
    emit('scroll')
    expect(onGeometry).toHaveBeenLastCalledWith(expect.anything(), 'scrollbar')
    expect(controller.isCurrent(afterDown)).toBe(true)
  }

  const { controller, root, pointer, emit, addChild } = viewportFixture()
  const ticket = controller.snapshot()
  emit('pointerdown', { clientX: 322, clientY: 60, isPrimary: true, button: 0 }, [addChild(), root])
  emit('pointerdown', { clientX: 322, clientY: 60, isPrimary: false, button: 0 })
  emit('pointerdown', { clientX: 322, clientY: 60, isPrimary: true, button: 1 })
  root.offsetWidth = 304
  pointer(312)
  root.offsetWidth = 319
  root.scrollHeight = root.clientHeight
  pointer(322)
  expect(controller.isCurrent(ticket)).toBe(true)
})

it('settles only the latest write token and frame request', async () => {
  const { controller, wheel, root, onGeometry, emit } = viewportFixture(() => {})
  const initial = controller.snapshot()
  controller.beginLayout(initial)
  await vi.advanceTimersByTimeAsync(8)
  wheel()
  const later = controller.snapshot()
  controller.placeBottom(later)
  await vi.advanceTimersByTimeAsync(8)
  expect(root.scrollTo).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(8)
  expect(root.scrollTop).toBe(800)

  onGeometry.mockImplementationOnce(() => controller.beginLayout(later))
  await vi.advanceTimersByTimeAsync(16)
  emit('scroll')
  expect(onGeometry).toHaveBeenLastCalledWith(expect.anything(), 'program')
  await vi.advanceTimersByTimeAsync(16)
  emit('scroll')
  expect(onGeometry).toHaveBeenLastCalledWith(expect.anything(), 'geometry')
})

it('clears scrollbar gesture provenance on scrollend next pointerdown blur detach or another scroll input', () => {
  for (const end of ['scrollend', 'pointerdown', 'blur', 'detach', 'wheel', 'keydown', 'touchmove']) {
    const { controller, element, doc, pointer, emit, wheel, onGeometry, detach } = viewportFixture()
    pointer(322)
    emit('scroll')
    expect(onGeometry).toHaveBeenLastCalledWith(element, 'scrollbar')
    if (end === 'scrollend') emit(end)
    if (end === 'pointerdown' || end === 'blur') doc.defaultView.dispatchEvent(new Event(end))
    if (end === 'wheel') wheel()
    if (end === 'keydown') emit('keydown', { key: 'PageDown' })
    if (end === 'touchmove') {
      emit('touchstart', { touches: [{ identifier: 1, clientX: 40, clientY: 60 }] })
      emit('touchmove', { touches: [{ identifier: 1, clientX: 40, clientY: 40 }] })
    }
    if (end === 'detach') {
      detach()
      onGeometry.mockClear()
      emit('scroll')
      expect(onGeometry).not.toHaveBeenCalled()
      controller.attach(element)
    }
    onGeometry.mockClear()
    emit('scroll')
    expect(onGeometry).toHaveBeenCalledExactlyOnceWith(element, 'geometry')
  }
})

it('reveals without stealing focus or scrolling to focus', async () => {
  const { controller, root, doc, addChild } = viewportFixture()
  const node = addChild()
  const destination = node as unknown as HTMLElement
  const composer = addChild()
  doc.activeElement = composer
  let mounted = false
  const mount = vi.fn(() => { mounted = true })
  const row = { mount, find: () => mounted ? destination : null, afterUpdate: async () => {} }
  const move = controller.reveal(controller.beginNavigation(), row, true)
  expect(mount).toHaveBeenCalledTimes(1)
  expect(node.focus).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(16)
  await move
  expect(mount).toHaveBeenCalledTimes(1)
  expect(node.focus).toHaveBeenCalledWith({ preventScroll: true })
  expect(root.scrollTo).not.toHaveBeenCalled()

  mounted = false
  node.focus.mockClear()
  const nextMove = controller.reveal(controller.beginNavigation(), row, true)
  doc.activeElement = composer
  await vi.advanceTimersByTimeAsync(16)
  await nextMove
  expect(mount).toHaveBeenCalledTimes(2)
  expect(doc.activeElement).toBe(composer)
  expect(node.focus).not.toHaveBeenCalled()
})

it('rejects stale or inert focus and restores a reordered row only from document focus', async () => {
  const { controller, doc, wheel, addChild } = viewportFixture()
  const node = addChild()
  const target = node as unknown as HTMLElement
  const previous = doc.body as unknown as Element
  const mount = vi.fn()
  const row = { mount, find: () => null, afterUpdate: async () => {} }
  const ticket = controller.snapshot()
  const move = controller.reveal(ticket, row, true)
  await Promise.resolve()
  wheel()
  await vi.advanceTimersByTimeAsync(16)
  await move
  expect(mount).toHaveBeenCalledTimes(1)
  expect(controller.focus(ticket, target, previous)).toBe(false)

  const current = controller.snapshot()
  node.inert = true
  expect(controller.focus(current, target, previous)).toBe(false)
  node.inert = false
  doc.activeElement = addChild()
  expect(controller.focus(current, target, target, true)).toBe(false)
  doc.activeElement = doc.body
  expect(controller.focus(current, target, target, true)).toBe(true)
})
