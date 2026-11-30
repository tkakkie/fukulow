import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { errors, type CDPSession, type Page, type Request } from '@playwright/test'
import type { installStartupFault } from './first-paint-startup-fault.ts'
import { screenSequence, STARTUP_REACH_CAP_MS, startupScreenScript, type ScreenSample } from './first-paint-startup-screen.ts'

type FaultNavigation = ReturnType<Awaited<ReturnType<typeof installStartupFault>>['beginNavigation']>
export type StartupArm = 'A' | 'B'

function now() {
  return performance.timeOrigin + performance.now()
}

function startupRead(url: string, method: string) {
  const { pathname } = new URL(url)
  const match = /^\/api\/v1\/orgs\/[^/]+\/(startup|me|channels|message-authors|channels\/[^/]+\/timeline)$/.exec(pathname)
  if (!match) return null
  const read = match[1].endsWith('/timeline') ? 'timeline' : match[1]
  return method === (read === 'message-authors' ? 'POST' : 'GET') ? read : null
}

function observeRequests(page: Page) {
  const entries = new Map<Request, { start: number; end: number | null; status: number | null; failure: string | null }>()
  page.on('request', (request) => {
    entries.set(request, { start: now(), end: null, status: null, failure: null })
  })
  page.on('response', (response) => {
    const entry = entries.get(response.request())
    if (entry) entry.status = response.status()
  })
  page.on('requestfinished', (request) => {
    const entry = entries.get(request)
    if (!entry) return
    const timing = request.timing()
    entry.end = timing.responseEnd >= 0 ? Math.max(entry.start, timing.startTime + timing.responseEnd) : now()
  })
  page.on('requestfailed', (request) => {
    const entry = entries.get(request)
    if (!entry) return
    entry.end = now()
    entry.failure = request.failure()?.errorText ?? 'requestfailed'
  })
  return entries
}

export async function captureStartupNavigation(options: {
  page: Page
  cdp: CDPSession
  url: string
  run: number
  output: string
  screenshotPrefix: string
  fault: Awaited<ReturnType<typeof installStartupFault>>
}) {
  const { page, cdp } = options
  const entries = observeRequests(page)
  const cachedRequestIds = new Set<string>()
  const assets: Array<{ requestId: string; path: string; cached: boolean }> = []
  cdp.on('Network.requestServedFromCache', ({ requestId }) => cachedRequestIds.add(requestId))
  cdp.on('Network.responseReceived', ({ requestId, response }) => {
    const path = new URL(response.url).pathname
    if (path.startsWith('/assets/')) assets.push({ requestId, path, cached: response.fromDiskCache ?? false })
  })
  const samples: ScreenSample[] = []
  const shots: Array<ReturnType<typeof screenshot>> = []
  let complete = () => {}
  const completion = new Promise<void>((resolve) => { complete = resolve })
  let finished = false
  let fcpMs: number | null = null
  let timelineVisibleMs: number | null = null
  let navigationError: string | null = null
  let start = 0
  let errorFrames = 0

  async function screenshot(label: string) {
    const requestedAt = now()
    const file = `${options.screenshotPrefix}-${label}.png`
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const { data } = await Promise.race([
        cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Screenshot timed out')), 2_000)
        }),
      ])
      await writeFile(join(options.output, file), Buffer.from(data, 'base64'))
      return { label, requestedAt, file }
    } catch (error) {
      return { label, requestedAt, file: null, error: String(error) }
    } finally {
      clearTimeout(timer)
    }
  }

  function finish(timeline: number | null) {
    if (finished) return
    finished = true
    timelineVisibleMs = timeline
    shots.push(screenshot(timeline === null ? 'cap' : 'timeline'))
    complete()
  }

  await page.exposeBinding('__fpStartupFcp', ({ frame }, ms: number) => {
    if (frame === page.mainFrame() && fcpMs === null) fcpMs = ms
  })
  await page.exposeBinding('__fpStartupSample', ({ frame }, frameSample: ScreenSample) => {
    if (frame !== page.mainFrame() || finished) return
    const cutoff = start + STARTUP_REACH_CAP_MS - frameSample.timeOrigin
    if (frameSample.atMs > cutoff && (frameSample.timelineVisibleMs === null || frameSample.timelineVisibleMs > cutoff)) {
      finish(null)
      return
    }
    const previous = samples.at(-1)?.state
    samples.push({ ...frameSample, atMs: frameSample.timelineVisibleMs ?? frameSample.atMs })
    if (frameSample.state === 'error' && previous !== 'error') shots.push(screenshot(`error-${++errorFrames}`))
    if (frameSample.timelineVisibleMs !== null) finish(frameSample.timelineVisibleMs)
  })
  await page.addInitScript(startupScreenScript())

  const navigation = options.fault.beginNavigation()
  start = now()
  const cap = setTimeout(() => finish(null), STARTUP_REACH_CAP_MS)
  shots.push(delay(1_000).then(() => screenshot('1s')), delay(5_000).then(() => screenshot('5s')))
  void page.goto(options.url, { waitUntil: 'commit', timeout: STARTUP_REACH_CAP_MS }).catch((error) => {
    if (!finished && !(error instanceof errors.TimeoutError)) navigationError = String(error)
  })
  try {
    await completion
  } finally {
    clearTimeout(cap)
    await navigation.end()
  }

  const screenshots = await Promise.all(shots)
  const timeOrigin = samples[0]?.timeOrigin ?? start
  // The wall-clock guard also covers time spent waiting for the document to commit.
  const endMs = timelineVisibleMs ?? Math.min(STARTUP_REACH_CAP_MS, Math.max(0, start + STARTUP_REACH_CAP_MS - timeOrigin))
  const cutoff = timeOrigin + endMs
  const states = screenSequence(samples, endMs)
  const beforeEnd = [...entries].filter(([, entry]) => entry.start < cutoff)
  const requests = beforeEnd.flatMap(([request, entry]) => {
    const read = startupRead(request.url(), request.method())
    return read ? [{
      read, url: request.url(), method: request.method(),
      startMs: entry.start - timeOrigin, endMs: entry.end === null ? null : entry.end - timeOrigin,
      status: entry.status, failure: entry.failure,
      outcome: entry.failure ? 'failed' : entry.end === null ? 'pending' : 'response',
    }] : []
  })
  const unrelatedNetworkFailures = beforeEnd.flatMap(([request, entry]) =>
    entry.failure && entry.end !== null && entry.end <= cutoff && !navigation.injectedRequests.has(request)
      ? [{ url: request.url(), failure: entry.failure, endMs: entry.end - timeOrigin }]
      : [],
  )
  const injections = summarizeInjections(navigation, timeOrigin)
  const delayEnd = injections[0]?.delayEndMs ?? null
  return {
    run: options.run, fcpMs, timelineVisibleMs, reachedTimeline: timelineVisibleMs !== null,
    delayEndToTimelineMs: timelineVisibleMs !== null && delayEnd !== null ? timelineVisibleMs - delayEnd : null,
    capMs: STARTUP_REACH_CAP_MS, observationEndMs: endMs,
    lastScreenState: states.at(-1)?.state ?? 'blank', screenStates: states,
    screenshots: screenshots.sort((a, b) => a.requestedAt - b.requestedAt)
      .map(({ requestedAt, ...shot }) => ({ ...shot, requestedAtMs: requestedAt - timeOrigin })),
    assets: assets.map(({ requestId, path, cached }) => ({ path, cached: cached || cachedRequestIds.has(requestId) })),
    requests, requestCountBeforeTimelineOrCap: beforeEnd.length,
    apiRequestCountBeforeTimelineOrCap: beforeEnd.filter(([request]) => new URL(request.url()).pathname.startsWith('/api/v1/')).length,
    injections, unrelatedNetworkFailures, navigationError,
  }
}

function summarizeInjections(navigation: FaultNavigation, timeOrigin: number) {
  const relative = (time: number | null) => time === null ? null : time - timeOrigin
  return navigation.injections.map(({ start, upstreamEnd, delayEnd, end, ...injection }) => ({
    ...injection, startMs: relative(start), upstreamEndMs: relative(upstreamEnd),
    delayEndMs: relative(delayEnd), endMs: relative(end),
  }))
}
