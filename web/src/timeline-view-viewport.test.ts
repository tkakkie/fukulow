import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTimelineScrollController } from './timeline-scroll'
import { createTimelineViewController } from './timeline-view'
import { viewportFixture } from './viewport-test-helpers'
import { deferred } from './unread-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('passes a viewport ticket to Latest and skips placement when user input wins during the read', async () => {
  const { controller, element, wheel, root } = viewportFixture()
  const read = deferred<void>()
  const loadLatest = vi.fn(() => read.promise)
  let searchActive = true
  const view = createTimelineViewController({
    scrollController: createTimelineScrollController(),
    viewport: controller,
    getScrollEl: () => element,
    getRowWindow: () => null,
    getFocusableMessageIds: () => [],
    setActiveRowId: () => {},
    afterUpdate: async () => {},
    hasNewer: () => true,
    loadLatest,
    search: { isActive: () => searchActive, jumpToLatest: vi.fn(), loadOlder: vi.fn() },
  })
  const searchTicket = controller.snapshot()
  const searchJump = view.jumpToBottom()
  expect(loadLatest).not.toHaveBeenCalled()
  expect(controller.isCurrent(searchTicket)).toBe(true)
  await searchJump

  searchActive = false
  const jump = view.jumpToBottom()
  expect(loadLatest).toHaveBeenCalledWith(controller.snapshot())
  wheel()
  read.resolve()
  await jump
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo).not.toHaveBeenCalled()
})

it('signals viewport navigation before revealing from a Message row key', () => {
  const { controller, element } = viewportFixture()
  const reveal = vi.fn(async () => {})
  const view = createTimelineViewController({
    scrollController: createTimelineScrollController(),
    viewport: controller,
    getScrollEl: () => element,
    getRowWindow: () => ({ reveal }),
    getFocusableMessageIds: () => ['first', 'next'],
    setActiveRowId: () => {},
    afterUpdate: async () => {},
  })
  const submitted = controller.snapshot()
  const row = { getAttribute: () => 'first' }
  const target = { closest: () => row }
  view.handleRowKeydown({
    key: 'ArrowDown', target, currentTarget: target, preventDefault: vi.fn(),
  } as unknown as KeyboardEvent)
  expect(reveal).toHaveBeenCalledWith('next', true, 'start', controller.snapshot())
  expect(controller.claimAdmission(submitted)).toBeNull()
})

it('drops an anchor application when its deferred reveal outlives the visit', async () => {
  const { controller, element, root } = viewportFixture()
  const render = deferred<void>()
  const captureAnchor = vi.fn()
  const reveal = vi.fn(() => render.promise)
  const view = createTimelineViewController({
    scrollController: { captureAnchor, jumpToBottom: () => 'scroll_bottom' },
    viewport: controller,
    getScrollEl: () => element,
    getRowWindow: () => ({ reveal }),
    getFocusableMessageIds: () => [],
    setActiveRowId: () => {},
    afterUpdate: async () => {},
  })
  const ticket = controller.snapshot()
  view.applyScrollAction('scroll_search_anchor', null, 'hit', ticket)
  expect(reveal).toHaveBeenCalledWith('hit', false, 'start', ticket)
  controller.setVisit(Symbol('same hit'), 'target')
  render.resolve()
  await vi.advanceTimersByTimeAsync(32)
  expect(root.scrollTo).not.toHaveBeenCalled()
  expect(captureAnchor).not.toHaveBeenCalled()
})
