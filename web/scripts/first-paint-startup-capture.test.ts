import { EventEmitter } from 'node:events'
import type { CDPSession, Page } from '@playwright/test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { captureStartupNavigation } from './first-paint-startup-capture.ts'
import { installStartupFault } from './first-paint-startup-fault.ts'
import type { ScreenSample } from './first-paint-startup-screen.ts'

vi.mock('node:fs/promises', () => ({ writeFile: vi.fn(async () => {}) }))
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}))

function request(read: string, method = 'GET') {
  return {
    url: () => `https://example.test/api/v1/orgs/a/${read}`,
    method: () => method,
    timing: () => ({ responseEnd: -1 }),
    failure: () => ({ errorText: 'net::ERR_FAILED' }),
  }
}

async function fixture() {
  vi.useFakeTimers()
  const frame = {}
  const bindings = new Map()
  let timeOrigin = 0
  const page = Object.assign(new EventEmitter(), {
    addInitScript: vi.fn(async () => {}),
    exposeBinding: async (name: string, callback: unknown) => { bindings.set(name, callback) },
    mainFrame: () => frame,
    goto: vi.fn(async () => { timeOrigin = performance.timeOrigin + performance.now() }),
  })
  const cdp = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({ data: '' })) })
  const fault = await installStartupFault({ route: vi.fn() }, { kind: 'none' })
  const result = captureStartupNavigation({
    page: page as unknown as Page, cdp: cdp as unknown as CDPSession, url: 'https://example.test/',
    output: '', screenshotPrefix: 'nav', run: 1, fault,
  })
  await vi.advanceTimersByTimeAsync(0)
  return {
    page, cdp, result,
    paint: (ms: number) => bindings.get('__fpStartupFcp')({ frame }, ms),
    sample: (atMs: number, state: ScreenSample['state'], timelineVisibleMs: number | null = null) =>
      bindings.get('__fpStartupSample')({ frame }, { timeOrigin, atMs, state, timelineVisibleMs }),
  }
}

afterEach(() => vi.useRealTimers())

describe('first-paint startup capture', () => {
  it('records screen transitions, timed screenshots and outcomes for startup and fallback requests', async () => {
    const { page, cdp, result, paint, sample } = await fixture()
    const startup = request('startup')
    page.emit('request', startup)
    await vi.advanceTimersByTimeAsync(50)
    page.emit('response', { request: () => startup, status: () => 503 })
    page.emit('requestfinished', startup)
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
      fcpMs: 40, reachedTimeline: true, timelineVisibleMs: 200, lastScreenState: 'timeline',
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
    expect(evidence.unrelatedNetworkFailures).toHaveLength(1)
  })

  it('records a nonreach at the 20 second cap', async () => {
    const { result, sample } = await fixture()
    await vi.advanceTimersByTimeAsync(50)
    sample(50, 'loading')
    await vi.advanceTimersByTimeAsync(19_950)
    const evidence = await result
    expect(evidence).toMatchObject({
      fcpMs: null, timelineVisibleMs: null, reachedTimeline: false, lastScreenState: 'loading', observationEndMs: 20_000,
    })
    expect(evidence.screenshots.map((shot) => shot.label)).toEqual(['1s', '5s', 'cap'])
  })
})
