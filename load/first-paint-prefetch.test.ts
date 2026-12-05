import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prefetchCell } from './first-paint-prefetch-config.ts'
import { readPrefetchEvidenceInPage } from './first-paint-prefetch.ts'

test('prefetch extends rev-2 cells with matched controls without changing the default runner', () => {
  assert.equal(prefetchCell({}), undefined)
  assert.deepEqual(prefetchCell({ FIRST_PAINT_PREFETCH: 'before' }), {
    arm: 'before', intentDelayMs: 50, intentCancel: undefined, intentControl: undefined,
  })
  assert.equal(prefetchCell({ FIRST_PAINT_PREFETCH: 'after', FIRST_PAINT_INTENT_DELAY_MS: '100' })?.intentDelayMs, 100)
  assert.equal(prefetchCell({ FIRST_PAINT_PREFETCH: 'after', FIRST_PAINT_INTENT_CONTROL: 'hover' })?.intentCancel, 'leave')
  assert.throws(() => prefetchCell({
    FIRST_PAINT_PREFETCH: 'after', FIRST_PAINT_INTENT_DELAY_MS: '100', FIRST_PAINT_INTENT_CANCEL: 'move',
  }), /50 ms/)
})

test('capture counts pre-click starts, passes abort evidence through, and tags ordinary startup and recovery', () => {
  const timeline = '/api/v1/orgs/fixture/channels/target/timeline'
  const path = '/api/v1/orgs/{org}/channels/{channel}/timeline'
  const call = (start: number, end: number | null, search = '', status = 200) =>
    ({ path, rawPathname: timeline, search, method: 'GET', start, end, status, headersEnd: start + 10 })
  const globals = {
    __fp345: {
      apiCalls: [call(1, 16), call(21, 90, '', 0), call(92, 110), call(120, 140, '?before_position=10'), call(150, 170)],
      wsSubscribeSentMs: 117, wsSubscribedMs: 140, positioningReleasedMs: 144,
    },
    __fpPrefetch: [
      { time: 20, event: { kind: 'gate', status: 'qualified' } },
      { time: 20, event: { kind: 'request', id: 1, path: timeline, reason: 'speculative', state: 'started' } },
      { time: 72, event: { kind: 'request', id: 1, path: timeline, reason: 'speculative', state: 'aborted' } },
      { time: 72, event: { kind: 'invalidated' } },
      { time: 91, event: { kind: 'request', id: 2, path: timeline, reason: 'normal', state: 'started' } },
    ],
  }
  Object.assign(globalThis, globals)
  try {
    const report = readPrefetchEvidenceInPage({
      before: '/previous', path: '/target', timeline, intentAt: 20, actionAt: 70, cancelled: true,
    })
    assert.equal(report.requests, 5)
    assert.equal(report.completed, 4)
    assert.equal(report.aborted, 1)
    assert.equal(report.qualified, 1)
    assert.equal(report.invalidated, 1)
    assert.deepEqual(report.pages.map(page => page.reason), ['speculative', 'invalidation recovery', 'invalidation recovery'])
    assert.deepEqual(report.cancelledFirstPageCalls[0], { outcome: 'aborted', inFlightAtCancel: true })
    const counts = report.counts[`GET ${path}`]
    assert.equal(counts.startup.completed, 1)
    assert.equal(counts.pagination.completed, 1)
    assert.equal(counts.speculative.aborted, 1)
  } finally {
    Reflect.deleteProperty(globalThis, '__fp345')
    Reflect.deleteProperty(globalThis, '__fpPrefetch')
  }
})
