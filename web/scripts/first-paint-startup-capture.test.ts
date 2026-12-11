import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import type { CDPSession, Page } from '@playwright/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureStartupNavigation } from './first-paint-startup-capture.ts'
import { scoreStartupNavigation } from './first-paint-startup-outcome.ts'
import type { StartupFetch } from './first-paint-startup-path.ts'
import type { ProxyEvidence, ProxyRequest, StartupFault } from './first-paint-startup-fault.ts'
import type { StartupReadAbort } from './first-paint-startup-requests.ts'
import { CHANNEL_READ_MARK, STARTUP_LIST_VISIBLE, STARTUP_SOCKET_READY, startupObservationScript, type StartupMark } from './first-paint-startup-observation.ts'
import { TIMELINE_FALLBACK_OUTCOME, TIMELINE_FALLBACK_START, TIMELINE_GRACE_ARMED, TIMELINE_HEADERS, TIMELINE_LOSER_RETIRED,
  type TimelineTag } from './first-paint-startup-timeline-evidence.ts'
import { countTimelineStarts } from './first-paint-startup-criteria.ts'
import type { ScreenSample } from './first-paint-startup-screen.ts'
import { withScenarioProbeGlobals } from './first-paint-scenarios-test-helpers.ts'
import { installFirstPaintProbe } from './first-paint-probe.ts'
import type { Condition1487 } from './first-paint-1487-fault.ts'
import type { Position } from './first-paint-1487-position.ts'

vi.mock('node:fs/promises', () => ({ writeFile: vi.fn(async () => {}) }))
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown) => new Promise((resolve) => setTimeout(() => resolve(value), ms)),
}))

function request(read: string, method = 'GET', org = 'a', headers = {}) {
  return {
    url: () => `https://example.test/api/v1/orgs/${org}/${read}`,
    method: () => method,
    headers: () => headers,
    timing: () => ({ responseEnd: -1 }),
    failure: () => ({ errorText: 'net::ERR_FAILED' }),
    isNavigationRequest: () => false,
  }
}

async function fixture(makeEvidence?: (timeOrigin: number) => ProxyEvidence, observationArm?: 'A′' | 'A″', condition?: Condition1487) {
  vi.useFakeTimers()
  const frame = {}
  const bindings = new Map()
  let timeOrigin = 0
  const assets = ['js', 'css', 'wasm'].map((ext) => ({ path: `/assets/app.${ext}`, transferSize: 0, decodedBodySize: 1, responseEndMs: 20 }))
  const page = Object.assign(new EventEmitter(), {
    addInitScript: vi.fn(async () => {}),
    close: vi.fn(async () => { page.emit('close') }),
    exposeBinding: async (name: string, callback: unknown) => { bindings.set(name, callback) },
    mainFrame: () => frame,
    goto: vi.fn(async () => { timeOrigin = performance.timeOrigin + performance.now() }),
  })
  const cdp = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({ data: '' })) })
  const beginTeardown = vi.fn()
  const proxy = { beginNavigation: () => ({
    beginTeardown,
    end: () => makeEvidence?.(timeOrigin) ?? { proxyRequests: [], injections: [], heldRequests: 0, transportErrors: [] },
  }) }
  const result = captureStartupNavigation({
    page: page as unknown as Page, cdp: cdp as unknown as CDPSession, url: 'https://example.test/',
    output: '', screenshotPrefix: 'nav', run: 1, proxy, appliedProfile: null, observationArm,
    position1487: condition ? { expectedMessage: 'unread', latestMessage: 'latest', condition } : undefined,
  })
  await vi.advanceTimersByTimeAsync(0)
  bindings.get('__fpStartupAssets')({ frame }, assets)
  return {
    page, cdp, result, beginTeardown,
    observeFetch: (fetch: StartupFetch) => bindings.get('__fpStartupRead')({ frame }, 0, fetch),
    observeReadAbort: (abort: StartupReadAbort) => bindings.get('__fpStartupReadAbort')({ frame }, abort),
    markWasmInit: (ms: number) => bindings.get('__fpStartupWasmInit')({ frame }, ms),
    marks: (entries: StartupMark[]) => bindings.get('__fpStartupMarks')({ frame }, entries),
    position: (value: Position) => bindings.get('__fp1487Position')({ frame }, value),
    paint: (ms: number) => bindings.get('__fpStartupFcp')({ frame }, ms),
    sample: (atMs: number, state: ScreenSample['state'], timelineVisibleMs: number | null = null) =>
      bindings.get('__fpStartupSample')({ frame }, { timeOrigin, atMs, state, timelineVisibleMs }),
  }
}

afterEach(() => vi.useRealTimers())

async function capture1487Fixture(condition: Condition1487, reconcileStartMs: number) {
  const capture = await fixture(undefined, 'A″', condition)
  capture.sample(0, 'loading')
  await vi.advanceTimersByTimeAsync(reconcileStartMs)
  const channels = request('channels', 'GET', 'a', { 'x-fukulow-read-id': 'ch-1' })
  capture.page.emit('request', channels)
  capture.marks([{ name: CHANNEL_READ_MARK, atMs: reconcileStartMs, id: 'ch-1', reasons: ['reconcile'] }])
  await vi.advanceTimersByTimeAsync(200 - reconcileStartMs)
  capture.marks([{ name: STARTUP_SOCKET_READY, atMs: 100, id: null, reasons: [] }])
  capture.page.emit('response', { request: () => channels, status: () => 200 })
  capture.page.emit('requestfinished', channels)
  capture.position({ firstRowMs: 200, correctPositionMs: 200, opening: 'correct' })
  capture.sample(200, 'timeline', 200)
  return capture
}

it.each(['natural', 'list-first', 'list-delayed'] as const)(
  'ends #1487 %s after Ready and a settled reconcile that started before Ready', async condition => {
    const capture = await capture1487Fixture(condition, 90)
    capture.marks([{ name: STARTUP_LIST_VISIBLE, atMs: 190, id: null, reasons: [] }])
    await vi.advanceTimersByTimeAsync(50)
    expect(capture.beginTeardown).toHaveBeenCalled()
    expect(await capture.result).toMatchObject({ observationEndMs: 250, observation: {
      listVisibleMs: 190, socketReadyMs: 100, requests: [{ startMs: 90, endMs: 200, postReadyReconcile: false }],
    } })
  },
)

it('keeps strict post-Ready attribution for #1487 superseded', async () => {
  const capture = await capture1487Fixture('superseded', 90)
  capture.marks([{ name: STARTUP_LIST_VISIBLE, atMs: 190, id: null, reasons: [] }])
  await vi.advanceTimersByTimeAsync(19_799)
  expect(capture.beginTeardown).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await capture.result).toMatchObject({ observationEndMs: 20_000 })
})

it('waits for #1487 list visibility after the superseded replacement settles', async () => {
  const capture = await capture1487Fixture('superseded', 150)
  await vi.advanceTimersByTimeAsync(60)
  expect(capture.beginTeardown).not.toHaveBeenCalled()
  capture.marks([{ name: STARTUP_LIST_VISIBLE, atMs: 260, id: null, reasons: [] }])
  await vi.advanceTimersByTimeAsync(40)
  expect(await capture.result).toMatchObject({ observationEndMs: 300, observation: {
    listVisibleMs: 260, reconcileEndMs: 200, requests: [{ postReadyReconcile: true }],
  } })
})

it('returns #1487 evidence with a missing list observation at the cap', async () => {
  const capture = await capture1487Fixture('superseded', 150)
  await vi.advanceTimersByTimeAsync(19_799)
  expect(capture.beginTeardown).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await capture.result).toMatchObject({
    observationEndMs: 20_000, observation: { listVisibleMs: null, reconcileEndMs: 200 },
    position1487: { firstRowMs: 200, correctPositionMs: 200, opening: 'correct' },
  })
  expect(capture.page.close).toHaveBeenCalledOnce()
})

it('returns a #1487 capture when neither the Channel list nor the Timeline appears by the cap', async () => {
  const capture = await fixture(undefined, 'A″', 'natural')
  capture.sample(0, 'loading')
  await vi.advanceTimersByTimeAsync(19_999)
  expect(capture.beginTeardown).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await capture.result).toMatchObject({
    observationEndMs: 20_000, timelineVisibleMs: null, observation: { listVisibleMs: null },
    position1487: { firstRowMs: null, correctPositionMs: null, opening: null },
  })
})

it('retains #1487 page errors alongside the observed endpoints', async () => {
  const capture = await capture1487Fixture('superseded', 150)
  capture.page.emit('pageerror', new Error('uncaught error'))
  capture.marks([{ name: STARTUP_LIST_VISIBLE, atMs: 200, id: null, reasons: [] }])
  await vi.advanceTimersByTimeAsync(50)
  expect(await capture.result).toMatchObject({
    pageErrors1487: ['uncaught error'], observation: { listVisibleMs: 200, reconcileEndMs: 200 },
    position1487: { firstRowMs: 200, correctPositionMs: 200, opening: 'correct' },
  })
  expect(capture.page.close).toHaveBeenCalledOnce()
})

describe('first-paint startup capture', () => {
  it('preserves the default probe script and Timeline result without the #1487 hook', async () => {
    const { page, paint, sample, result } = await fixture()
    expect(page.addInitScript).toHaveBeenCalledTimes(1)
    paint(15)
    sample(30, 'timeline', 30)
    await vi.advanceTimersByTimeAsync(5_000)
    const run = await result
    expect(run).toMatchObject({ fcpMs: 15, timelineVisibleMs: 30, observationEndMs: 30, reachedTimeline: true })
    expect(run).not.toHaveProperty('position1487')
    expect(run).not.toHaveProperty('pageErrors1487')
  })

  it('records screen transitions, timed screenshots and outcomes for startup and fallback requests', async () => {
    const { page, cdp, result, markWasmInit, paint, sample } = await fixture()
    const startup = request('startup')
    page.emit('request', startup)
    await vi.advanceTimersByTimeAsync(50)
    page.emit('response', { request: () => startup, status: () => 503 })
    page.emit('requestfinished', startup)
    markWasmInit(25.25)
    paint(40)
    sample(50, 'loading')
    const channels = request('channels')
    page.emit('request', channels)
    await vi.advanceTimersByTimeAsync(50)
    sample(100, 'error')
    sample(100, 'error')
    page.emit('response', { request: () => channels, status: () => 200 })
    page.emit('requestfinished', channels)
    const authors = request('message-authors', 'POST')
    page.emit('request', authors)
    page.emit('requestfailed', authors)
    await vi.advanceTimersByTimeAsync(50)
    sample(150, 'channel-list')
    await vi.advanceTimersByTimeAsync(50)
    sample(200, 'timeline', 200)
    page.emit('request', request('me'))
    await vi.advanceTimersByTimeAsync(4_800)
    const evidence = await result
    expect(evidence).toMatchObject({
      wasmInitMs: 5.25, fcpMs: 40, reachedTimeline: true, timelineVisibleMs: 200, lastScreenState: 'timeline',
      requestCountBeforeTimelineOrCap: 3, apiRequestCountBeforeTimelineOrCap: 3,
    })
    expect(evidence.screenStates.map(({ state, durationMs }) => [state, durationMs])).toEqual([
      ['blank', 50], ['loading', 50], ['error', 50], ['channel-list', 50], ['timeline', 0],
    ])
    expect(evidence.screenshots.map((shot) => shot.label)).toEqual(['error-1', 'timeline', '1s', '5s'])
    expect(cdp.send).toHaveBeenCalledTimes(4)
    expect(evidence.requests).toMatchObject([
      { read: 'startup', status: 503, outcome: 'response', startMs: 0, endMs: 50 },
      { read: 'channels', status: 200, outcome: 'response', startMs: 50, endMs: 100 },
      { read: 'message-authors', status: null, outcome: 'failed', startMs: 100, endMs: 100 },
    ])
    expect(evidence.transportErrors).toHaveLength(1)
  })

  it('records a nonreach at the 20 second cap', async () => {
    const { result, sample } = await fixture()
    await vi.advanceTimersByTimeAsync(50)
    sample(50, 'loading')
    await vi.advanceTimersByTimeAsync(19_950)
    const evidence = await result
    expect(evidence).toMatchObject({
      wasmInitMs: null, fcpMs: null, timelineVisibleMs: null, reachedTimeline: false, lastScreenState: 'loading', observationEndMs: 20_000,
    })
    expect(evidence.screenshots.map((shot) => shot.label)).toEqual(['1s', '5s', 'cap'])
  })
  it('records a browser retry after an injected reset without inferring a fallback', async () => {
    const { page, result, sample, observeFetch } = await fixture((timeOrigin) => {
      const proxyRequest = {
        path: '/api/v1/orgs/a/startup', method: 'GET', upgrade: false, error: null, headersAt: null, bodyEndAt: null,
        startAt: timeOrigin + 15, endAt: timeOrigin + 20, proxyMs: 5,
      }
      return {
        proxyRequests: [
          { ...proxyRequest, status: null, upstreamMs: null, outcome: 'reset' },
          { ...proxyRequest, startAt: timeOrigin + 30, endAt: timeOrigin + 40,
            proxyMs: 10, status: 200, upstreamMs: 9, outcome: 'response' },
        ],
        injections: [{ requestIndex: 0, fault: { kind: 'reset' }, outcome: 'applied', delayEndAt: null, heldMs: null }],
        heldRequests: 0, transportErrors: [],
      }
    })
    const startup = request('startup')
    await vi.advanceTimersByTimeAsync(10)
    page.emit('request', startup)
    await vi.advanceTimersByTimeAsync(40)
    page.emit('response', { request: () => startup, status: () => 200 })
    page.emit('requestfinished', startup)
    observeFetch({ path: '/api/v1/orgs/a/startup', startMs: 10, headersMs: 45, status: 200,
      bodyEndMs: 50, bodyValid: true, signalAborted: false, signalAbortedAtMs: null, rejectedAtMs: null, rejectionPhase: null,
      signalAbortedOnRejection: null })
    sample(50, 'timeline', 50)
    await vi.advanceTimersByTimeAsync(4_950)
    const evidence = await result
    expect(evidence.fallbackReads).toBe(0)
    expect(evidence.startupRequests).toMatchObject([
      { proxyRequestIndex: 0, abortedMs: 20, receivedMs: null, path: 'startup', browserRetried: true },
      { proxyRequestIndex: 1, abortedMs: null, receivedMs: 50, path: 'startup', browserRetried: false },
    ])
  })

})

it.each([true, false])('ignores HTTP/2 cancellation and WebSocket errors during page.close (reached=%s)', async (reached) => {
  const open = request(reached ? 'members' : 'channels')
  const { page, cdp, result, sample, beginTeardown } = await fixture((timeOrigin) => {
    const stream = { path: new URL(open.url()).pathname, method: 'GET', upgrade: false, startAt: timeOrigin + 1,
      headersAt: timeOrigin + 1, bodyEndAt: null, upstreamMs: null, status: 200, error: null }
    return {
      proxyRequests: [
        { ...stream, endAt: null, proxyMs: null, outcome: 'pending' },
        { ...stream, path: '/api/v1/ws', upgrade: true, upstreamMs: 1, endAt: timeOrigin + 2,
          proxyMs: 1, status: 101, outcome: 'response' },
      ],
      injections: [], transportErrors: [], heldRequests: 0,
    }
  })
  await vi.advanceTimersByTimeAsync(1)
  page.emit('request', open)
  page.emit('response', { request: () => open, status: () => 200 })
  cdp.emit('Network.webSocketCreated', { requestId: 'ws', url: 'wss://example.test/api/v1/ws' })
  page.close.mockImplementation(async () => {
    expect(beginTeardown).toHaveBeenCalledOnce()
    page.emit('requestfailed', open)
    cdp.emit('Network.webSocketFrameError', { requestId: 'ws', errorMessage: 'connection closed' })
    cdp.emit('close')
    page.emit('close')
  })
  await vi.advanceTimersByTimeAsync(9)
  if (reached) sample(10, 'timeline', 10)
  await vi.advanceTimersByTimeAsync(reached ? 5_000 : 19_990)
  const evidence = await result
  expect(evidence.reachedTimeline).toBe(reached)
  expect(evidence.proxyRequests).toMatchObject([
    { status: 200, outcome: 'pending', bodyEndAt: null },
    { status: 101, upgrade: true },
  ])
  expect(evidence.transportErrors).toEqual([])
  expect(scoreStartupNavigation(evidence, { kind: 'none' }, 'unthrottled', 'A').validityFailures).toEqual([])
})

it.each(['crash', 'close', 'CDP close'])('rejects a capture on %s before teardown', async (event) => {
  const { page, cdp, result } = await fixture()
  if (event === 'CDP close') cdp.emit('close')
  else page.emit(event)
  await expect(result).rejects.toThrow(/crashed|closed|disconnected/)
  await vi.advanceTimersByTimeAsync(5_000)
})

it.each([{ kind: 'hang' }, { kind: 'none' }] as const)(
  'counts a $kind Startup still pending without abort or reset at the cap as a product failure',
  async (fault: StartupFault) => {
    const startupPath = '/api/v1/orgs/a/startup'
    const { page, result, sample, observeFetch } = await fixture((timeOrigin) => {
      const held = fault.kind === 'hang'
      const proxy: ProxyRequest = {
        path: startupPath, method: 'GET', upgrade: false, error: null, startAt: timeOrigin + 50,
        headersAt: null, bodyEndAt: null, upstreamMs: null, status: null,
        endAt: held ? timeOrigin + 20_001 : null, proxyMs: held ? 19_951 : null, outcome: held ? 'released' : 'pending',
      }
      return {
        proxyRequests: [proxy], transportErrors: [], heldRequests: 0,
        injections: held ? [{ requestIndex: 0, fault, outcome: 'released', delayEndAt: null, heldMs: 19_951 }] : [],
      }
    })
    const startup = request('startup')
    await vi.advanceTimersByTimeAsync(50)
    sample(50, 'loading')
    page.emit('request', startup)
    observeFetch({ path: startupPath, startMs: 50, headersMs: null, status: null, bodyEndMs: null,
      bodyValid: null, signalAborted: false, signalAbortedAtMs: null, rejectedAtMs: null, rejectionPhase: null, signalAbortedOnRejection: null })
    await vi.advanceTimersByTimeAsync(19_950)
    const evidence = await result
    expect(evidence).toMatchObject({
      reachedTimeline: false, observationEndMs: 20_000, startupPath: 'startup-pending-at-cap',
      startupRequests: [{ receivedMs: null, abortedMs: null, path: 'startup-pending-at-cap' }],
    })
    expect(scoreStartupNavigation(evidence, fault, 'unthrottled', 'A')).toEqual({
      validityFailures: [], productOutcomes: ['startup-pending-at-cap', 'never-reached'],
    })
  },
)

it('exempts the observed Startup signal abort while active but keeps a pre-teardown WebSocket error', async () => {
  const path = '/api/v1/orgs/a/startup'
  const { page, cdp, result, sample, observeFetch } = await fixture((timeOrigin) => ({
    proxyRequests: [{ path, method: 'GET', upgrade: false, startAt: timeOrigin + 50, headersAt: null, bodyEndAt: null,
      upstreamMs: null, endAt: timeOrigin + 10_050, proxyMs: 10_000, status: null, outcome: 'client-abort', error: null }],
    injections: [{ requestIndex: 0, fault: { kind: 'hang' }, outcome: 'released', delayEndAt: null, heldMs: 10_000 }],
    heldRequests: 0, transportErrors: [],
  }))
  const startup = { ...request('startup'), failure: () => ({ errorText: 'net::ERR_ABORTED' }) }
  await vi.advanceTimersByTimeAsync(50)
  page.emit('request', startup)
  sample(50, 'loading')
  await vi.advanceTimersByTimeAsync(10_000)
  observeFetch({ path, startMs: 50, headersMs: null, status: null, bodyEndMs: null, bodyValid: null,
    signalAborted: true, signalAbortedAtMs: 10_050, rejectedAtMs: 10_050, rejectionPhase: 'before-headers', signalAbortedOnRejection: true })
  page.emit('requestfailed', startup)
  page.emit('request', request('channels'))
  cdp.emit('Network.webSocketCreated', { requestId: 'ws', url: 'wss://example.test/api/v1/ws' })
  cdp.emit('Network.webSocketFrameError', { requestId: 'ws', errorMessage: 'pre-teardown WebSocket error' })
  await vi.advanceTimersByTimeAsync(50)
  sample(10_100, 'timeline', 10_100)
  const evidence = await result
  expect(evidence).toMatchObject({
    startupPath: 'fallback-after-deadline', transportErrors: ['/api/v1/ws: pre-teardown WebSocket error'],
  })
})

it.each([
  { label: 'scores the deadline as a product outcome', aborts: true, error: 'net::ERR_ABORTED', browserError: false, proxyError: false },
  { label: 'voids a cancellation without signal evidence', aborts: false, error: 'net::ERR_ABORTED', browserError: true, proxyError: true },
  { label: 'voids a connection reset even with signal evidence', aborts: true, error: 'net::ERR_CONNECTION_RESET', browserError: true, proxyError: false },
])('$label for the fallback Channel list', async ({ aborts, error, browserError, proxyError }) => {
  const org = 'org-123'
  const channels = { ...request('channels?archived=false', 'GET', org), failure: () => ({ errorText: error }) }
  const url = new URL(channels.url())
  const path = url.pathname + url.search
  const { page, result, sample, observeReadAbort } = await fixture((timeOrigin) => ({
    proxyRequests: [{ path, method: 'GET', upgrade: false, startAt: timeOrigin + 50, headersAt: null, bodyEndAt: null,
      upstreamMs: null, endAt: timeOrigin + 10_050, proxyMs: 10_000, status: null, outcome: 'client-abort', error: null }],
    injections: [], heldRequests: 0, transportErrors: [],
  }))
  const startup = request('startup', 'GET', org)
  page.emit('request', startup)
  await vi.advanceTimersByTimeAsync(50)
  page.emit('response', { request: () => startup, status: () => 503 })
  page.emit('requestfinished', startup)
  sample(50, 'loading')
  await withScenarioProbeGlobals('/', async ({ win }) => {
    const controller = new AbortController()
    let rejectFetch: (error: Error) => void = () => {}
    win.fetch = () => new Promise<Response>((_, reject) => {
      rejectFetch = reject
      controller.signal.addEventListener('abort', () => reject(new Error(error)), { once: true })
    })
    win.__fpStartupReadAbort = async (abort: StartupReadAbort) => observeReadAbort(abort)
    installFirstPaintProbe({ expectedOrg: org, expectedChannel: 'channel-123', notifyStartupTimeline: true })
    const read = (win.fetch as typeof fetch)(path, { signal: controller.signal })
    const failed = expect(read).rejects.toThrow(error)
    page.emit('request', channels)
    await vi.advanceTimersByTimeAsync(10_000)
    if (aborts) controller.abort()
    else rejectFetch(new Error(error))
    page.emit('requestfailed', channels)
    await failed
  })
  sample(10_050, 'error')
  await vi.advanceTimersByTimeAsync(9_950)
  const evidence = await result
  expect(evidence.startupPath).toBe('fallback-after-error')
  expect(evidence.transportErrors).toEqual([
    ...(browserError ? [`${path}: ${error}`] : []),
    ...(proxyError ? [`${path}: proxy saw a browser cancellation`] : []),
  ])
  expect(scoreStartupNavigation(evidence, { kind: 'none' }, 'unthrottled', 'A')).toEqual(
    browserError || proxyError
      ? { validityFailures: ['browser_proxy_transport'], productOutcomes: [] }
      : { validityFailures: [], productOutcomes: ['never-reached', 'error'] },
  )
})

it('keeps first Timeline timing and request counts while capturing the completed A11 read after it', async () => {
  const { page, result, sample, marks, beginTeardown } = await fixture(undefined, 'A′')
  sample(0, 'loading')
  await vi.advanceTimersByTimeAsync(100)
  sample(100, 'timeline', 100)
  await vi.advanceTimersByTimeAsync(200)
  expect(beginTeardown).not.toHaveBeenCalled()
  marks([
    { name: STARTUP_LIST_VISIBLE, atMs: 250, id: null, reasons: [] },
    { name: STARTUP_SOCKET_READY, atMs: 270, id: null, reasons: [] },
    { name: CHANNEL_READ_MARK, atMs: 298, id: 'ch-1', reasons: ['reconcile'] },
  ])
  const channels = request('channels', 'GET', 'a', { 'x-fukulow-read-id': 'ch-1' })
  page.emit('request', channels)
  await vi.advanceTimersByTimeAsync(100)
  expect(beginTeardown).not.toHaveBeenCalled()
  page.emit('response', { request: () => channels, status: () => 200 })
  page.emit('requestfinished', channels)
  await vi.advanceTimersByTimeAsync(11_699)
  expect(beginTeardown).not.toHaveBeenCalled()
  marks([{ name: CHANNEL_READ_MARK, atMs: 12_099, id: 'ch-2', reasons: ['reconcile'] }])
  page.emit('request', request('channels', 'GET', 'a', { 'x-fukulow-read-id': 'ch-2' }))
  await vi.advanceTimersByTimeAsync(1)
  expect(beginTeardown).toHaveBeenCalled()
  expect(await result).toMatchObject({
    timelineVisibleMs: 100, observationEndMs: 100, requestCountBeforeTimelineOrCap: 0,
    observation: { cutoffMs: 12_100, listVisibleMs: 250, socketReadyMs: 270, reconcileEndMs: 400,
      requests: [
        { readId: 'ch-1', postReadyReconcile: true, endMs: 400 },
        { readId: 'ch-2', postReadyReconcile: true, startMs: 12_099, endMs: null },
      ] },
  })
})

it('ends staged observation exactly twelve seconds after first Timeline when Ready remains absent', async () => {
  const { result, sample, beginTeardown } = await fixture(undefined, 'A′')
  sample(0, 'loading')
  await vi.advanceTimersByTimeAsync(100)
  sample(100, 'timeline', 100)
  await vi.advanceTimersByTimeAsync(11_999)
  expect(beginTeardown).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await result).toMatchObject({ timelineVisibleMs: 100, observation: { cutoffMs: 12_100, socketReadyMs: null } })
})

it('joins coincident Timeline reads by ID across typed marks, browser aborts and out-of-order proxy entries', async () => {
  const path = '/api/v1/orgs/a/initial-timeline'
  const initial = { requestId: 'tl-1', endpoint: 'initial-timeline', reason: 'initial', attempt: 1 } as const
  const grace = { requestId: 'tl-2', endpoint: 'initial-timeline', reason: 'headers-grace', attempt: 2 } as const
  const { page, result, sample, marks, observeReadAbort, markWasmInit } = await fixture((timeOrigin) => ({
    proxyRequests: [grace, initial].map((timeline, i) => ({
      path, method: 'GET', upgrade: false, timeline, startAt: timeOrigin + 50, headersAt: i ? null : timeOrigin + 60,
      bodyEndAt: i ? null : timeOrigin + 60, upstreamMs: i ? null : 3, endAt: timeOrigin + 60,
      proxyMs: 10, status: i ? null : 200, outcome: i ? 'client-abort' : 'response', error: null,
    })),
    injections: [], heldRequests: 0, transportErrors: [],
  }), 'A″')
  const browserRequest = ({ requestId, reason, attempt }: TimelineTag) => ({
    ...request('initial-timeline', 'GET', 'a', {
      'x-fukulow-timeline-read-id': requestId, 'x-fukulow-timeline-read-attempt': String(attempt),
      'x-fukulow-timeline-read-reason': reason,
    }),
    failure: () => ({ errorText: 'net::ERR_ABORTED' }),
  })
  const original = browserRequest(initial)
  const second = browserRequest(grace)
  sample(0, 'loading')
  await vi.advanceTimersByTimeAsync(50)
  page.emit('request', original)
  page.emit('request', second)
  await vi.advanceTimersByTimeAsync(10)
  observeReadAbort({ path, method: 'GET', requestId: 'tl-1', atMs: 60 })
  page.emit('requestfailed', original)
  page.emit('response', { request: () => second, status: () => 200 })
  page.emit('requestfinished', second)
  marks([
    { name: TIMELINE_GRACE_ARMED, atMs: 45, id: null, reasons: [], timeline: initial },
    { name: TIMELINE_FALLBACK_START, atMs: 50, id: null, reasons: [], timeline: grace },
    { name: TIMELINE_HEADERS, atMs: 60, id: null, reasons: [], timeline: grace },
    { name: TIMELINE_FALLBACK_OUTCOME, atMs: 60, id: null, reasons: [], timeline: { ...grace, outcome: 'authorized' } },
    { name: TIMELINE_LOSER_RETIRED, atMs: 60, id: null, reasons: [], timeline: { ...initial, settled: false } },
  ])
  page.emit('request', request('channels/b/timeline'))
  await vi.advanceTimersByTimeAsync(40)
  sample(100, 'timeline', 100)
  markWasmInit(140)
  await vi.advanceTimersByTimeAsync(12_000)
  const run = await result
  expect(run.transportErrors).toEqual([])
  expect(run.observation).toMatchObject({ wasmInitResolvedMs: 140, requests: [
    { timeline: initial, proxyRequestIndex: 1, abortedMs: 60, failedMs: 60, endMs: null },
    { timeline: grace, proxyRequestIndex: 0, abortedMs: null, headersMs: 60, endMs: 60 },
    { timeline: null },
  ], marks: [
    { timeline: initial }, { timeline: grace }, { timeline: grace },
    { timeline: { outcome: 'authorized' } }, { timeline: { settled: false } },
  ] })
  expect(countTimelineStarts(run.observation!)).toEqual({ initialTimelineStarts: 2, graceTimelineStarts: 1,
    generationTimelineStarts: 0, ordinaryTimelineStarts: 1, untaggedOrdinaryTimelineStarts: 1 })
})

it('keeps allowlisted Timeline mark details through the injected observer', () => {
  const emit = vi.fn(async () => {})
  const scope = { __fpStartupMarks: emit, top: {} }
  scope.top = scope
  const detail = { requestId: 'tl-2', endpoint: 'initial-timeline', reason: 'headers-grace', attempt: 2 }
  runInNewContext(startupObservationScript('A″'), {
    window: scope,
    PerformanceObserver: class {
      constructor(callback: (entries: { getEntries(): unknown[] }) => void) {
        callback({ getEntries: () => [
          { name: TIMELINE_FALLBACK_OUTCOME, startTime: 10, detail: { ...detail, outcome: 503, ignored: 'secret' } },
          { name: TIMELINE_LOSER_RETIRED, startTime: 15, detail: { ...detail, settled: false } },
          { name: 'unrelated', startTime: 16 },
        ] })
      }
      observe() {}
    },
  })
  expect(emit).toHaveBeenCalledExactlyOnceWith([
    { name: TIMELINE_FALLBACK_OUTCOME, atMs: 10, id: null, reasons: [], timeline: { ...detail, outcome: 503 } },
    { name: TIMELINE_LOSER_RETIRED, atMs: 15, id: null, reasons: [], timeline: { ...detail, settled: false } },
  ])
})
