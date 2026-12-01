import { expect, it } from 'vitest'
import { initialTimelineScrollState, stepTimelineScroll, type TimelineScrollInput } from './timeline-scroll'

const sync = {
  type: 'sync',
  channelId: 'channel',
  status: 'ready',
  selfId: 'self',
  pendingIds: [],
  messages: [],
  viewport: { pinned: true, followsTail: false },
} satisfies TimelineScrollInput

it('keeps pending rows and own tails from claiming a managed scroll', () => {
  const initial = initialTimelineScrollState('channel')
  const pending = stepTimelineScroll(initial, { ...sync, pendingIds: ['pending'] })
  expect(pending.action).toBe('none')
  const own = { id: 'mine', created_seq: 10, sender: 'self' }
  expect(stepTimelineScroll(pending.state, { ...sync, messages: [own] }).action).toBe('none')
  expect(stepTimelineScroll(pending.state, {
    ...sync, messages: [own], viewport: { pinned: false, followsTail: true },
  }).action).toBe('none')
  expect(stepTimelineScroll(pending.state, {
    ...sync,
    messages: [own, { id: 'other', created_seq: 11, sender: 'other' }],
    viewport: { pinned: true, followsTail: true },
  }).action).toBe('scroll_bottom')
})
