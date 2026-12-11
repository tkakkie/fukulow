import assert from 'node:assert/strict'
import test from 'node:test'
import { check1487, type Capture1487 } from '../../web/scripts/first-paint-1487-treatment.ts'
import { STARTUP_LIST_VISIBLE, startupObservation, type ObservedRead } from '../../web/scripts/first-paint-startup-observation.ts'

function capture(status: number): Capture1487 {
  const list = '/api/v1/orgs/a/startup?timeline=false'
  const timeline = '/api/v1/orgs/a/initial-timeline'
  const reads: ObservedRead[] = [list, timeline].map((path, index) => ({
    path, startMs: 1, endMs: index === 0 ? 320 : 10, headersMs: index === 0 ? 310 : 5,
    readId: null, abortedMs: null, proxyRequestIndex: index, status: index === 0 ? status : 200,
  }))
  return {
    observation: startupObservation('A″', 350, [{ name: STARTUP_LIST_VISIBLE, atMs: 340, id: null, reasons: [] }], reads),
    position1487: { firstRowMs: 350, correctPositionMs: 350, opening: 'correct' },
    pageErrors1487: [],
    proxyRequests: reads.map(read => ({
      path: read.path, method: 'GET', outcome: 'response', status: read.status!, startAt: read.startMs,
      endAt: read.endMs, bodyEndAt: read.endMs, headersAt: read.headersMs, upgrade: false, error: null,
      proxyMs: read.endMs! - read.startMs, upstreamMs: 9,
      transfer: { upstreamDispatchAt: 1, upstreamCompleteAt: 10, upstreamBodyBytes: 1, downstreamBodyBytes: 1 },
    })),
    injections: [{ requestIndex: 0, fault: { kind: 'delay', ms: 300 }, outcome: 'applied', delayEndAt: 310, heldMs: 300 }],
    heldRequests: 0, transportErrors: [], startupRequests: [],
    documentStatus: 200, reachedTimeline: true, appliedProfile: null, apiRequestCountBeforeTimelineOrCap: 2,
    capMs: 20_000, observationEndMs: 350,
    navigationError: null, assets: ['js', 'css', 'wasm'].map(ext => ({ path: `/assets/app.${ext}`, transferSize: 0, decodedBodySize: 1 })),
  } as Capture1487
}

test('scored list-delayed requires HTTP 200 even when the hold and ordering match', () => {
  assert.deepEqual(check1487(capture(200), 'list-delayed').failures, [])
  assert.deepEqual(check1487(capture(500), 'list-delayed').failures, ['unexpected_proxy_status'])
})

test('a completed non-upgrade response must be HTTP 200 even without an injected delay', () => {
  const run = capture(200)
  run.injections = []
  run.proxyRequests.push(
    { ...run.proxyRequests[0], path: '/api/v1/ws', status: 101, upgrade: true },
    { ...run.proxyRequests[0], outcome: 'client-abort', status: null },
  )
  assert.deepEqual(check1487(run, 'natural').failures, [])
  run.proxyRequests[1].status = 503
  assert.deepEqual(check1487(run, 'natural').failures, ['unexpected_proxy_status'])
})

test('scored evidence rejects missing list visibility only before the cap', () => {
  const run = capture(200)
  run.observation!.listVisibleMs = null
  assert.deepEqual(check1487(run, 'list-delayed').failures, ['missing_list_visible'])

  run.observationEndMs = run.capMs
  run.observation!.cutoffMs = run.capMs
  run.reachedTimeline = false
  run.timelineVisibleMs = null
  run.position1487 = { firstRowMs: null, correctPositionMs: null, opening: null }
  assert.deepEqual(check1487(run, 'list-delayed').failures, [])
})

test('scored evidence rejects captured page errors', () => {
  const run = capture(200)
  run.pageErrors1487 = ['uncaught error']
  assert.deepEqual(check1487(run, 'list-delayed').failures, ['capture_failed'])
})
