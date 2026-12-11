import { labelStartupPng, startupScreenshotSchedule } from './first-paint-startup-diag-shots.ts'
import { wasmInitDuration } from './first-paint-startup-init.ts'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { errors, type CDPSession, type Page } from '@playwright/test'
import { startupNow as now, type ProxyEvidence } from './first-paint-startup-fault.ts'
import type { StartupFetch } from './first-paint-startup-path.ts'
import { observeStartupRequests, type StartupReadAbort } from './first-paint-startup-requests.ts'
import type { AppliedProfile } from './first-paint-startup-treatment.ts'
import { screenSequence, STARTUP_REACH_CAP_MS, startupScreenScript, type ObservedAsset, type ScreenSample } from './first-paint-startup-screen.ts'

import type { StartupArm } from './first-paint-startup-plan.ts'
import { followupEnd, isChannelsRead, startupObservation, startupObservationScript, type StartupMark } from './first-paint-startup-observation.ts'
import type { Condition1487 } from './first-paint-1487-fault.ts'
import { positionScript, type Position, type PositionFixture } from './first-paint-1487-position.ts'

export type { StartupArm } from './first-paint-startup-plan.ts'

export async function captureStartupNavigation(options: {
  page: Page
  cdp: CDPSession
  url: string
  run: number
  output: string
  screenshotPrefix: string
  proxy: { beginNavigation(): { beginTeardown(): void; end(): ProxyEvidence } }
  appliedProfile: AppliedProfile
  observationArm?: StartupArm
  diagnostic?: { label: string; screenshots: boolean; observe: (remainingMs: number) => void }
  position1487?: PositionFixture & { condition: Condition1487 }
  signal1487?: AbortSignal
  verifyBrowser1487?: () => Promise<void>
}) {
  const positionFixture = options.position1487
  let position: Position = { firstRowMs: null, opening: null, correctPositionMs: null }
  const { page, cdp } = options
  const requests = observeStartupRequests(page, cdp)
  const samples: ScreenSample[] = []
  const assets: ObservedAsset[] = []
  const marks: StartupMark[] = []
  const pageErrors: string[] = []
  if (positionFixture) page.on('pageerror', error => { if (!tearingDown) pageErrors.push(error.message) })
  const fetches = new Map<number, StartupFetch>()
  let wasmInitResolved: number | undefined
  let wsSubscribedMs: number | null = null
  const shots: Array<Promise<Awaited<ReturnType<typeof screenshot>> | null>> = []
  const shot = (label: string) => startupScreenshotSchedule(screenshot, label, !positionFixture && (options.diagnostic?.screenshots ?? true))
  let complete = () => {}
  const completion = new Promise<void>((resolve) => { complete = resolve })
  let finished = false
  let tearingDown = false
  let disconnect: string | undefined
  function disconnected(message: string) {
    if (tearingDown) return
    disconnect = message
    complete()
  }
  page.once('crash', () => disconnected('Browser page crashed'))
  page.once('close', () => disconnected('Browser page closed during navigation'))
  cdp.once('close', () => disconnected('CDP disconnected during navigation'))
  const metrics: { fcpMs: number | null; timelineVisibleMs: number | null; navigationError: string | null } = {
    fcpMs: null, timelineVisibleMs: null, navigationError: null,
  }
  let start = 0
  let cap: ReturnType<typeof setTimeout>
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
      const png = Buffer.from(data, 'base64')
      await writeFile(join(options.output, file), options.diagnostic ? labelStartupPng(png, options.diagnostic.label) : png)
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
    metrics.timelineVisibleMs = timeline
    shots.push(shot(timeline === null ? 'cap' : 'timeline'))
    complete()
  }

  await page.exposeBinding('__fpStartupAssets', ({ frame }, entries: ObservedAsset[]) => {
    if (frame === page.mainFrame() && !tearingDown) assets.push(...entries)
  })
  await page.exposeBinding('__fpStartupRead', ({ frame }, index: number, fetch: StartupFetch) => {
    if (frame === page.mainFrame() && !tearingDown) fetches.set(index, fetch)
  })
  await page.exposeBinding('__fpStartupReadAbort', ({ frame }, abort: StartupReadAbort) => {
    if (frame === page.mainFrame()) requests.observeReadAbort(abort)
  })
  await page.exposeBinding('__fpStartupSubscribed', ({ frame }, ms: number) => {
    if (frame === page.mainFrame() && !tearingDown) wsSubscribedMs = ms
  })
  await page.exposeBinding('__fpStartupWasmInit', ({ frame }, ms: number) => {
    if (frame === page.mainFrame() && !tearingDown) wasmInitResolved = ms
  })
  await page.exposeBinding('__fpStartupFcp', ({ frame }, ms: number) => {
    if (frame === page.mainFrame() && !tearingDown && metrics.fcpMs === null) metrics.fcpMs = ms
  })
  await page.exposeBinding('__fpStartupSample', ({ frame }, frameSample: ScreenSample) => {
    if (frame !== page.mainFrame() || finished) return
    if (!samples.length) {
      clearTimeout(cap)
      cap = setTimeout(() => finish(null), Math.max(0, frameSample.timeOrigin + STARTUP_REACH_CAP_MS - now()))
    }
    if (frameSample.atMs > STARTUP_REACH_CAP_MS &&
        (frameSample.timelineVisibleMs === null || frameSample.timelineVisibleMs > STARTUP_REACH_CAP_MS)) {
      finish(null)
      return
    }
    const previous = samples.at(-1)?.state
    samples.push({ ...frameSample, atMs: frameSample.timelineVisibleMs ?? frameSample.atMs })
    if (frameSample.state === 'error' && previous !== 'error') shots.push(shot(`error-${++errorFrames}`))
    if (frameSample.timelineVisibleMs !== null) finish(frameSample.timelineVisibleMs)
  })
  await page.addInitScript(startupScreenScript())
  if (positionFixture) {
    await page.exposeBinding('__fp1487Position', ({ frame }, sample: Position) => {
      if (frame === page.mainFrame() && !tearingDown) position = sample
    })
    await page.addInitScript(positionScript(positionFixture, STARTUP_REACH_CAP_MS))
  }
  if (options.observationArm) {
    await page.exposeBinding('__fpStartupMarks', ({ frame }, entries: StartupMark[]) => {
      if (frame === page.mainFrame() && !tearingDown) marks.push(...entries)
    })
    await page.addInitScript(startupObservationScript(options.observationArm))
  }

  async function observeAfterTimeline(timeOrigin: number, deadline: number) {
    while (!disconnect) {
      const remainingMs = deadline - (now() - timeOrigin)
      if (remainingMs <= 0) break
      await delay(Math.min(50, remainingMs))
    }
  }

  const navigation = options.proxy.beginNavigation()
  start = now()
  cap = setTimeout(() => finish(null), STARTUP_REACH_CAP_MS)
  if (!positionFixture) shots.push(delay(1_000).then(() => shot('1s')), delay(5_000).then(() => shot('5s')))
  void page.goto(options.url, { waitUntil: 'commit', timeout: STARTUP_REACH_CAP_MS }).catch((error) => {
    if (!finished && !(error instanceof errors.TimeoutError)) metrics.navigationError = String(error)
  })
  let transport: ProxyEvidence
  let screenshots: Array<NonNullable<Awaited<typeof shots[number]>>>
  let timeOrigin: number
  let endMs: number
  let cutoffMs: number | undefined
  const abort = () => disconnected('Navigation interrupted')
  options.signal1487?.addEventListener('abort', abort, { once: true })
  if (options.signal1487?.aborted) abort()
  try {
    await completion
    clearTimeout(cap)
    if (disconnect) throw new Error(disconnect)
    timeOrigin = samples[0]?.timeOrigin ?? start
    endMs = metrics.timelineVisibleMs ?? STARTUP_REACH_CAP_MS
    if (positionFixture && options.observationArm) {
      // Use the same browser request and performance-mark join as the startup observation.
      while (!disconnect && (cutoffMs = now() - timeOrigin) < STARTUP_REACH_CAP_MS) {
        if (metrics.timelineVisibleMs !== null && position.correctPositionMs !== null) {
          const observed = startupObservation(options.observationArm, cutoffMs, marks,
            requests.observedReads(timeOrigin, [...fetches.values()], { proxyRequests: [], injections: [], transportErrors: [], heldRequests: 0 }, cutoffMs))
          // The ordinary reconcile may start before the app records Ready.
          if (observed.listVisibleMs !== null && observed.socketReadyMs !== null && observed.requests.some(read =>
            (positionFixture.condition === 'superseded' ? read.postReadyReconcile :
              isChannelsRead(read.path) && read.reasons.includes('reconcile')) &&
            (read.endMs !== null || read.failedMs != null))) break
        }
        await delay(Math.min(50, STARTUP_REACH_CAP_MS - cutoffMs))
      }
      cutoffMs = Math.min(cutoffMs ?? STARTUP_REACH_CAP_MS, STARTUP_REACH_CAP_MS)
      requests.beginTeardown()
      navigation.beginTeardown()
      tearingDown = true
    } else if (options.observationArm) {
      cutoffMs = metrics.timelineVisibleMs === null ? endMs : followupEnd(metrics.timelineVisibleMs)
      if (options.diagnostic) {
        const remainingMs = metrics.timelineVisibleMs === null ? 0 : followupEnd(metrics.timelineVisibleMs) - (now() - timeOrigin)
        options.diagnostic.observe(remainingMs)
      }
      if (metrics.timelineVisibleMs !== null) await observeAfterTimeline(timeOrigin, cutoffMs)
      // The fixed screenshot schedule may extend past the observation cutoff.
      requests.beginTeardown()
      navigation.beginTeardown()
      tearingDown = true
    }
    screenshots = (await Promise.all(shots)).filter((shot) => shot !== null)
    if (disconnect) throw new Error(disconnect)
    if (options.verifyBrowser1487) await options.verifyBrowser1487()
  } finally {
    options.signal1487?.removeEventListener('abort', abort)
    clearTimeout(cap)
    tearingDown = true
    requests.beginTeardown()
    navigation.beginTeardown()
    try {
      await page.close()
    } finally {
      transport = navigation.end()
    }
  }
  const { timelineVisibleMs, fcpMs, navigationError } = metrics
  const states = screenSequence(samples, endMs)
  const allFetches = [...fetches.values()]
  const observation = options.observationArm && cutoffMs !== undefined
    ? startupObservation(options.observationArm, cutoffMs, marks,
        requests.observedReads(timeOrigin, allFetches, transport, cutoffMs), wasmInitResolved ?? null)
    : null
  const observationEndMs = positionFixture ? cutoffMs ?? endMs : endMs
  const requestEvidence = requests.finish(transport, allFetches, options.url, timeOrigin, observationEndMs, timelineVisibleMs !== null, cutoffMs)
  if (requestEvidence.documentStatus === 200 && !samples.length) throw new Error('Missing first-paint page probe')
  const wasm = assets.filter(({ path }) => path.endsWith('.wasm'))
  const delayEnd = transport.injections[0]?.delayEndAt ?? null
  const initByCap = wasmInitResolved !== undefined && wasmInitResolved <= STARTUP_REACH_CAP_MS ? wasmInitResolved : undefined
  return {
    ...(positionFixture ? { position1487: position, pageErrors1487: pageErrors } : {}),
    run: options.run, timeOrigin, fcpMs: fcpMs !== null && fcpMs <= STARTUP_REACH_CAP_MS ? fcpMs : null,
    wasmInitMs: wasmInitDuration(initByCap, wasm.length === 1 ? wasm[0].responseEndMs : undefined),
    timelineVisibleMs, reachedTimeline: timelineVisibleMs !== null,
    delayEndToTimelineMs: timelineVisibleMs !== null && delayEnd !== null ? timelineVisibleMs - (delayEnd - timeOrigin) : null,
    capMs: STARTUP_REACH_CAP_MS, observationEndMs,
    lastScreenState: states.at(-1)?.state ?? 'blank', screenStates: states,
    screenshots: screenshots.sort((a, b) => a.requestedAt - b.requestedAt)
      .map(({ requestedAt, ...shot }) => ({ ...shot, requestedAtMs: requestedAt - start })),
    assets: assets.filter(({ responseEndMs }) => responseEndMs <= STARTUP_REACH_CAP_MS)
      .map(({ responseEndMs: _, ...asset }) => asset),
    observation, wsSubscribedMs, appliedProfile: options.appliedProfile,
    ...requestEvidence, ...transport, navigationError,
  }
}
