import { chromium, type BrowserContext, type Page } from '@playwright/test'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import type { LaunchWorker } from '../../load/startup-1367-diag/browser-artifact.ts'
import type { Profile } from '../../load/startup-1367-diag/browser-matrix.ts'
import { warmupNavigations } from '../../load/startup-1367-diag/browser-matrix.ts'
import { bounded } from '../../load/startup-1367-diag/browser-deadline.ts'
import { channel, label, org } from '../../load/startup-1367-diag/plan.ts'
import { initialReads, routePath } from '../../load/startup-1367-diag/browser-reads.ts'
import { captureStartupNavigation } from './first-paint-startup-capture.ts'
import { primeStartupCache } from './first-paint-startup-cells.ts'
import { startStartupProxy } from './first-paint-startup-fault.ts'
import { diagnosticProxy } from './first-paint-startup-diag-proxy.ts'
import { observeDiagnosticNetwork } from './first-paint-startup-diag-network.ts'
import { installLongTasks, pageScriptResults, pageTimings, scriptDocument } from './first-paint-startup-diag-page.ts'
import { browserAttempt, initialNetworkReads, validateBrowserBodies, waitForInitialReads } from './first-paint-startup-diag-attempt.ts'
import { STARTUP_THROTTLE, warmCacheConfirmed } from './first-paint-startup-treatment.ts'
import { collectRunMetrics } from './first-paint-extract.ts'
import { installFirstPaintProbe } from './first-paint-probe.ts'
import { configurePageNetwork } from './first-paint.ts'

const profileSettings = (profile: Profile): import('./first-paint.ts').NetworkProfile => ({ label: profile, rttMs: null, cdp: profile === 'throttled' ? { ...STARTUP_THROTTLE, offline: false } : null })
const probe = { expectedOrg: org, expectedChannel: channel }
const resolutionMs = 10

async function primeIdle(network: ReturnType<typeof observeDiagnosticNetwork>, signal: AbortSignal) {
  const start = performance.now()
  let idleSince = start
  let observed = network.reads.length
  while (performance.now() - start < 1000) {
    const now = performance.now()
    if (network.reads.length !== observed || network.reads.some(read => read.end === null)) {
      idleSince = now
      observed = network.reads.length
    } else if (now - idleSince >= 100) return { start, end: now, capped: false }
    await delay(5, undefined, { signal })
  }
  return { start, end: performance.now(), capped: true }
}

export const launchWorker: LaunchWorker = async (input, arm, output, signal) => {
  signal.throwIfAborted()
  const trace = diagnosticProxy(input.caddy)
  const proxy = await startStartupProxy(input.caddy, { kind: 'none' }, 'startup', trace)
  const launch = chromium.launch({
    headless: true, timeout: 25_000,
    args: [`--ignore-certificate-errors-spki-list=${proxy.spkiHash}`, '--disable-quic'],
  })
  const browser = await launch.catch(async error => {
    await proxy.close()
    throw error
  })
  const loop = monitorEventLoopDelay({ resolution: resolutionMs })

  async function context() {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
    try {
      await ctx.addCookies(input.cookie.split('; ').map(field => {
        const index = field.indexOf('=')
        return { name: field.slice(0, index), value: field.slice(index + 1), url: proxy.origin, secure: true, httpOnly: true }
      }))
      return ctx
    } catch (error) {
      await ctx.close()
      throw error
    }
  }

  async function tracedPage(page: Page, profile: Profile, cache: 'cold' | 'warm') {
    const cdp = await configurePageNetwork(page.context(), page, cache, profileSettings(profile))
    await installLongTasks(page)
    return { cdp, network: observeDiagnosticNetwork(cdp, proxy.origin) }
  }

  function measureLoop() {
    loop.disable()
    const sampleCount = loop.count
    const timing = {
      resolutionMs, sampleCount, p50Ms: sampleCount ? loop.percentile(50) / 1e6 : null,
      p95Ms: sampleCount ? loop.percentile(95) / 1e6 : null, maxMs: sampleCount ? loop.max / 1e6 : null,
    }
    loop.reset()
    return timing
  }

  return {
    version: browser.version(), proxy, trace,
    async *warmups(signal) {
      const ctx = await context()
      try {
        for (let run = 1; run <= warmupNavigations; run++) {
          signal.throwIfAborted()
          const scope = trace.begin('warmup')
          loop.enable()
          const page = await ctx.newPage()
          const own = AbortSignal.any([signal, AbortSignal.timeout(45_000)])
          const failures: string[] = []
          try {
            await bounded((async () => {
              await page.addInitScript(installFirstPaintProbe, probe)
              await configurePageNetwork(ctx, page, 'warm', profileSettings('unthrottled'))
              await page.goto(`${proxy.origin}/`, { waitUntil: 'commit', timeout: 20_000 })
              await collectRunMetrics(page, { runNumber: run, ...probe, primaryTimeoutMs: 20_000, diagnosticTimeoutMs: 1 })
            })(), own)
          } catch { failures.push('warmup-incomplete') }
          finally {
            await page.close()
          }
          await setImmediate()
          await scope.settle(AbortSignal.timeout(1000)).catch(() => { failures.push('warmup-proxy-drain') })
          const result = scope.end()
          yield { ...result, failures, reads: [], detail: { loop: measureLoop() } }
          if (result.unfinished) throw new Error('Warmup proxy requests still live')
        }
      } finally {
        await ctx.close()
      }
    },
    async capture({ route, profile, mode, run, frozen, signal }) {
      const full = mode === 'full' || mode === 'screenshots-off'
      const natural = full || mode === 'setup'
      const primed = full || mode === 'prime-close' || mode === 'prime-drain'
      const path = routePath(route)
      const url = proxy.origin + path
      const expected = initialReads(arm, route)
      const failures: string[] = []
      const scope = trace.begin('prime')
      const warmBefore = proxy.diagnosticIdleSockets?.() ?? null
      const boundaries: Record<string, number> = { start: performance.now() }
      let ctx: BrowserContext | undefined
      let observation: Awaited<ReturnType<typeof tracedPage>>['network'] | undefined
      let prime: typeof observation
      let primeOutcome: string | undefined
      let primeDrain: Awaited<ReturnType<typeof primeIdle>> | undefined
      let pageTiming: Awaited<ReturnType<typeof pageTimings>> | undefined
      let shapes: Awaited<ReturnType<typeof validateBrowserBodies>> | undefined
      let script: Awaited<ReturnType<typeof pageScriptResults>> | undefined
      let fullDetail: object | undefined
      let unsafeCleanup = false
      let warmAtCapture: number | null = null
      loop.enable()

      async function navigate(context: BrowserContext) {
        if (primed) {
          boundaries.primeStart = performance.now()
          await primeStartupCache(context, url, async page => {
            prime = (await tracedPage(page, profile, 'cold')).network
          }, async outcome => {
            primeOutcome = outcome
            boundaries.primeBoundary = performance.now()
            if (mode === 'prime-drain' && prime) {
              primeDrain = await primeIdle(prime, signal)
            }
            boundaries.primeClose = performance.now()
          })
          boundaries.primeClosed = performance.now()
        }
        scope.stage('capture')
        const page = await context.newPage()
        if (full) await page.addInitScript(installFirstPaintProbe, { ...probe, notifyStartupTimeline: true })
        const { cdp, network } = await tracedPage(page, profile, 'warm')
        observation = network
        boundaries.captureStart = performance.now()
        warmAtCapture = proxy.diagnosticIdleSockets?.() ?? null
        if (full) {
          const observationEnded = new AbortController()
          const result = await captureStartupNavigation({
            cdp, page, url, run, output, screenshotPrefix: `diagnostic-${arm}-${run}`,
            proxy, appliedProfile: profileSettings(profile).cdp, observationArm: arm === 'A' ? 'A' : 'A′',
            diagnostic: { label, screenshots: mode !== 'screenshots-off', observe(remainingMs) {
              boundaries.followupTarget = performance.now() + Math.max(0, remainingMs)
              if (remainingMs <= 0) return
              const followup = AbortSignal.any([signal, observationEnded.signal, AbortSignal.timeout(Math.ceil(remainingMs))])
              void validateBrowserBodies(network, expected, followup)
                .then(result => { shapes = result }, () => {})
              void (async () => {
                pageTiming = await bounded(pageTimings(page), AbortSignal.any([followup, AbortSignal.timeout(1500)]))
                // Sample near the cutoff without holding the page open past the rev-5 window.
                const refreshIn = boundaries.followupTarget - performance.now() - 400
                if (refreshIn <= 0) return
                await delay(refreshIn, undefined, { signal: followup })
                pageTiming = await bounded(pageTimings(page), AbortSignal.any([followup, AbortSignal.timeout(300)]))
              })().catch(() => {})
            } },
          }).finally(() => observationEnded.abort())
          boundaries.captureClosed = performance.now()
          if (!result.reachedTimeline || result.documentStatus !== 200) failures.push('full-timeline-unconfirmed')
          if (!warmCacheConfirmed(result.assets, true)) failures.push('warm-assets-unconfirmed')
          if (result.transportErrors.length || result.heldRequests) failures.push('full-proxy-transport')
          fullDetail = {
            timelineMs: result.timelineVisibleMs, fcpMs: result.fcpMs, wasmInitMs: result.wasmInitMs,
            wsSubscribedMs: result.wsSubscribedMs, listVisibleMs: result.observation?.listVisibleMs ?? null,
            socketReadyMs: result.observation?.socketReadyMs ?? null,
            followupCutoffMs: result.observation?.cutoffMs ?? null,
            shots: result.screenshots.map(shot => ({ label: shot.label, file: shot.file, requestedAtMs: shot.requestedAtMs })),
          }
        } else {
          const compact = AbortSignal.any([signal, AbortSignal.timeout(6000)])
          if (!natural) scope.document(path, scriptDocument(frozen ?? []))
          await bounded((async () => {
            await page.goto(url, { waitUntil: 'commit', timeout: 6000 })
            if (!natural) {
              await page.waitForFunction('Boolean(window.diagnosticReads)', undefined, { timeout: 6000 })
              script = await pageScriptResults(page)
            }
            if (natural) shapes = await validateBrowserBodies(network, expected, compact)
            else await waitForInitialReads(network, expected, compact)
            pageTiming = await pageTimings(page)
          })(), compact)
          boundaries.compactCutoff = performance.now()
        }
      }

      try {
        const opening = context()
        try { ctx = await bounded(opening, signal) }
        catch {
          unsafeCleanup = true
          void opening.then(late => late.close()).catch(() => {})
          throw new Error('Context creation unconfirmed')
        }
        await bounded(navigate(ctx), signal)
      } catch {
        failures.push('browser-attempt-incomplete')
      } finally {
        boundaries.closeStart = performance.now()
        scope.stage('close')
        try {
          await bounded(ctx?.close() ?? Promise.resolve(), AbortSignal.timeout(4000))
          await setImmediate()
          await scope.settle(AbortSignal.timeout(2000))
        } catch { unsafeCleanup = true; failures.push('browser-teardown-unconfirmed') }
      }
      boundaries.closeEnd = performance.now()
      const { hops, unfinished } = scope.end()
      const loopStats = measureLoop()
      const result = browserAttempt({ network: observation, page: pageTiming, hops, expected, shapes, script, failures,
        document: { path, resolvedPath: full && route === 'root' ? routePath('channel') : undefined },
      })
      const initial = observation ? initialNetworkReads(observation, expected) : []
      const first = initial[0]?.event
      if (first && initial.some(({ event }) => event && event.start < first.start)) failures.push('account-predecessor-unconfirmed')
      const frozenReads = mode === 'setup' && first && !failures.length ? initial.flatMap(({ read, event }) => event
        ? [{ ...read, offset: event.start - first.start, headers: result.reads.find(item => item.name === read.name)?.hop?.requestHeaders ?? {} }] : []) : undefined
      const scriptSchedule = script?.map(read => {
        const expected = frozen?.find(item => item.name === read.name)
        const measured = result.reads.find(item => item.name === read.name)
        const firstRead = result.reads.find(item => item.name === 'account')
        const accountStart = script?.find(item => item.name === 'account')?.start
        const firstArrival = firstRead?.hop?.arrival
        return { name: read.name, target: expected?.offset,
          page: accountStart == null ? null : read.start - accountStart,
          cdp: measured && firstRead ? measured.start - firstRead.start : null,
          proxy: measured?.hop && firstArrival != null ? measured.hop.arrival - firstArrival : null,
        }
      })
      if (!natural && hops.filter(hop => hop.synthetic && hop.stage === 'capture').length !== 1) failures.push('synthetic-document-unconfirmed')
      if (unsafeCleanup || unfinished) failures.push('stop-live-work')
      return { ...result, frozen: frozenReads, detail: { capture: result.detail,
        prime: prime?.reads, primeSockets: prime?.sockets, primeOutcome, primeDrain, boundaries, full: fullDetail,
        loop: loopStats, scriptSchedule, warmBefore, warmAtCapture, warmAfter: proxy.diagnosticIdleSockets?.() ?? null, unfinished,
      } }
    },
    async close() {
      try { await browser.close() } finally { await proxy.close() }
    },
  }
}
