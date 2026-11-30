import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { classifyFirstPageCalls, parseIntentDelay, selectFirstVisitTargetInPage } from './first-paint-intent.ts'
import { classifyChannelFirstVisitRun, parseScenario, summarizeChannelFirstVisitCell } from './first-paint-scenarios-summary.ts'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

test('intent delay defaults off and validates explicit durations', () => {
  for (const input of [undefined, '', '0']) assert.equal(parseIntentDelay(input), 0)
  assert.equal(parseIntentDelay(' 125 '), 125)
  for (const input of ['-1', '1.5', 'NaN', '30001']) assert.throws(() => parseIntentDelay(input), /FIRST_PAINT_INTENT_DELAY_MS/)
  assert.equal(parseScenario('topic-first-open'), 'topic-first-open')
})

test('dispatches pointer-down before waiting and starts the timed phase at click', async () => {
  vi.useFakeTimers()
  const events: string[] = []
  const button = {
    isConnected: true,
    dataset: { topicId: 'topic-id' },
    dispatchEvent(event: PointerEvent) {
      assert.equal(event.isPrimary, true)
      assert.equal(event.button, 0)
      events.push(event.type)
    },
    click() { events.push('click') },
  }
  vi.stubGlobal('PointerEvent', class extends Event {
    constructor(type: string, init: PointerEventInit) { super(type, init); Object.assign(this, { isPrimary: init.isPrimary, button: init.button }) }
  })
  vi.stubGlobal('document', { querySelector: () => button })
  vi.stubGlobal('window', { __fp345: { apiCalls: [{}], beginPhase() { events.push('begin') } } })
  const options = { orgA: 'org', targetChannelId: 'channel', buttonSelector: 'button', topic: false, intentDelayMs: 0 }
  const off = selectFirstVisitTargetInPage(options)
  assert.deepEqual(events, ['begin', 'click'])
  assert.equal((await off).ok, true)
  events.length = 0

  const on = selectFirstVisitTargetInPage({ ...options, topic: true, intentDelayMs: 125 })
  vi.advanceTimersByTime(124)
  assert.deepEqual(events, ['pointerdown'])
  vi.advanceTimersByTime(1)
  assert.deepEqual(events, ['pointerdown', 'begin', 'click'])
  assert.deepEqual(await on, { ok: true, pathname: '/o/org/c/channel/t/topic-id', topicId: 'topic-id',
    firstPage: { path: '/api/v1/orgs/org/channels/channel/topics/topic-id/messages', apiStartIndex: 1 } })
})

test('counts completed and in-flight hits, misses, and extra first-page requests', () => {
  const prefetched = { beforeClick: true, endMs: -25, status: 200 }
  const normal = { beforeClick: false, endMs: 75, status: 200 }
  const invalidated = { beforeClick: true, endMs: -1, status: 0 }
  assert.deepEqual(classifyFirstPageCalls([prefetched]), {
    prefetchRequests: 1, selectionRequests: 0, extraRequests: 0, hit: true, endMs: -25,
  })
  assert.equal(classifyFirstPageCalls([{ ...prefetched, endMs: 25 }]).hit, true)
  assert.equal(classifyFirstPageCalls([normal]).extraRequests, 0)
  assert.deepEqual(classifyFirstPageCalls([invalidated, normal]), {
    prefetchRequests: 1, selectionRequests: 1, extraRequests: 1, hit: false, endMs: 75,
  })
  const base = { targetChannelMatched: true, timelineVisibleMs: 5, timelinePaintedMs: 10, firstNamedRowMs: 12, apiCalls: [] }
  const runs = [[prefetched], [normal], [invalidated, normal]].map((firstPageCalls, index) =>
    classifyChannelFirstVisitRun({ ...base, run: index + 1, firstPageCalls }, { requireAuthorLookup: false, intentDelayMs: 25 }))
  const network = { label: 'rtt-0ms', rttMs: 0, cdp: null } as const
  assert.deepEqual(summarizeChannelFirstVisitCell(network, runs).intentPrefetch, {
    hits: 1, misses: 2, extraRequestsPerSelection: [0, 0, 1],
  })
  const legacy = classifyChannelFirstVisitRun({ ...base, run: 1 }, { requireAuthorLookup: false })
  assert.equal(Object.hasOwn(summarizeChannelFirstVisitCell(network, [legacy]), 'intentPrefetch'), false)
})
