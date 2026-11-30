import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { classifyFirstPageCalls, parseIntentCancel, parseIntentDelay, selectFirstVisitTargetInPage, type CancelledFirstPageCall } from './first-paint-intent.ts'
import { classifyChannelFirstVisitRun, parseScenario, summarizeCancelledIntentCell, summarizeChannelFirstVisitCell } from './first-paint-scenarios-summary.ts'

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
  assert.equal(JSON.stringify(await off), '{"ok":true,"pathname":"/o/org/c/channel"}')
  events.length = 0

  const on = selectFirstVisitTargetInPage({ ...options, topic: true, intentDelayMs: 125 })
  vi.advanceTimersByTime(124)
  assert.deepEqual(events, ['pointerdown'])
  vi.advanceTimersByTime(1)
  assert.deepEqual(events, ['pointerdown', 'begin', 'click'])
  assert.deepEqual(await on, { ok: true, pathname: '/o/org/c/channel/t/topic-id', topicId: 'topic-id',
    firstPage: { path: '/api/v1/orgs/org/channels/channel/topics/topic-id/messages', apiStartIndex: 1 } })
})

test.each(['move', 'leave'] as const)('cancel %s waits for intent then leaves without selecting', async (intentCancel) => {
  vi.useFakeTimers()
  const prior = { end: null }
  const active = { end: null }
  const completed = { end: 1 }
  const apiCalls: { end: number | null }[] = [prior]
  const other = { isConnected: true, dataset: { topicId: 'other' }, dispatchEvent: vi.fn() }
  const button = {
    isConnected: true,
    dataset: { topicId: 'first' },
    dispatchEvent: vi.fn((event: PointerEvent) => {
      if (event.type === 'pointerdown') apiCalls.push(active, completed)
    }),
    click: vi.fn(),
  }
  vi.stubGlobal('PointerEvent', class extends Event {
    constructor(type: string, init: PointerEventInit) { super(type, init); Object.assign(this, { relatedTarget: init.relatedTarget }) }
  })
  vi.stubGlobal('document', { querySelector: () => button, querySelectorAll: () => [button, other] })
  const beginPhase = vi.fn()
  vi.stubGlobal('window', { location: { pathname: '/o/org/c/channel' }, __fp345: { apiCalls, beginPhase } })
  const result = selectFirstVisitTargetInPage({
    orgA: 'org', targetChannelId: 'channel', buttonSelector: 'button', topic: true, intentDelayMs: 125, intentCancel,
  })
  vi.advanceTimersByTime(124)
  assert.deepEqual(button.dispatchEvent.mock.calls.map(([event]) => event.type), ['pointerdown'])
  vi.advanceTimersByTime(1)
  assert.deepEqual(button.dispatchEvent.mock.calls.map(([event]) => event.type), ['pointerdown', 'pointerleave'])
  assert.equal(button.dispatchEvent.mock.calls[1][0].relatedTarget, intentCancel === 'move' ? other : null)
  assert.deepEqual(other.dispatchEvent.mock.calls.map(([event]) => event.type), intentCancel === 'move' ? ['pointerenter'] : [])
  assert.equal(beginPhase.mock.calls.length, 0)
  assert.equal(button.click.mock.calls.length, 0)
  assert.deepEqual(apiCalls, [{ end: null }, { end: null, inFlightAtCancel: true }, { end: 1 }])
  assert.deepEqual(await result, {
    ok: true, pathname: '/o/org/c/channel/t/first', topicId: 'first', startingPath: '/o/org/c/channel',
    firstPage: { path: '/api/v1/orgs/org/channels/channel/topics/first/messages', apiStartIndex: 1 },
  })
})

test('cancel mode is opt-in and rejects unknown actions', () => {
  assert.equal(parseIntentCancel(undefined), undefined)
  assert.equal(parseIntentCancel(' '), undefined)
  assert.equal(parseIntentCancel(' move '), 'move')
  assert.equal(parseIntentCancel('leave'), 'leave')
  assert.throws(() => parseIntentCancel('click'), /FIRST_PAINT_INTENT_CANCEL/)
})

test.each(['channel-first-visit', 'topic-first-open'] as const)('reports every cancelled intent for %s', (scenario) => {
  const calls: CancelledFirstPageCall[] = [
    { outcome: 'completed', inFlightAtCancel: false },
    { outcome: 'aborted', inFlightAtCancel: true },
    { outcome: 'aborted', inFlightAtCancel: false },
    { outcome: 'failed', inFlightAtCancel: true },
    { outcome: 'pending', inFlightAtCancel: true },
  ]
  const summary = summarizeCancelledIntentCell({ label: 'rtt-80ms', rttMs: 80, cdp: null }, [
    { run: 1, valid: true, invalidReason: null, cancelledFirstPageCalls: calls },
    { run: 2, valid: true, invalidReason: null, cancelledFirstPageCalls: [] },
    { run: 3, valid: false, invalidReason: 'cancel_move_target_not_found', cancelledFirstPageCalls: null },
  ], scenario)
  assert.deepEqual(summary, {
    scenario, network: 'rtt-80ms', rttMs: 80, cache: 'warm', runs: 3, validRuns: 2, invalidRuns: 1,
    invalidReasons: { cancel_move_target_not_found: 1 },
    cancelledIntents: [
      { run: 1, requestsStarted: 5, completed: 1, aborted: 2, failed: 1, pending: 1, inFlightAtCancel: 3, abortedInFlight: 1, extraRequests: 5 },
      { run: 2, requestsStarted: 0, completed: 0, aborted: 0, failed: 0, pending: 0, inFlightAtCancel: 0, abortedInFlight: 0, extraRequests: 0 },
    ],
  })
})

test('serializes the default click run and cell in the existing format', () => {
  const run = classifyChannelFirstVisitRun({
    run: 1, targetChannelMatched: false, timelineVisibleMs: null, timelinePaintedMs: null, firstNamedRowMs: null, apiCalls: [],
  })
  const cell = summarizeChannelFirstVisitCell({ label: 'rtt-0ms', rttMs: 0, cdp: null }, [run])
  assert.equal(JSON.stringify(run),
    '{"run":1,"valid":false,"invalidReason":"target_channel_mismatch","targetChannelMatched":false,"timelineVisibleMs":null,"timelinePaintedMs":null,"firstNamedRowMs":null,"timelineEndMs":null,"authorsEndMs":null,"authorLag":null,"apiCalls":[]}')
  assert.equal(JSON.stringify(cell),
    '{"scenario":"channel-first-visit","network":"rtt-0ms","rttMs":0,"cache":"warm","runs":1,"validRuns":0,"invalidRuns":1,"metEligible":false,"comparisonStatus":"INCONCLUSIVE","ineligibleReason":"failed_runs","invalidReasons":{"target_channel_mismatch":1},"timelineVisibleMs":null,"timelinePaintedMs":null,"firstNamedRowMs":null,"timelineEndMs":null,"authorsEndMs":null,"authorLag":null,"authorLagP90":null,"targetChannelMatchedCount":0,"apiByPath":{}}')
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
