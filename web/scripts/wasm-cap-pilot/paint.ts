import { join } from 'node:path'
import type { Browser, BrowserContext, BrowserContextOptions, CDPSession, Page } from '@playwright/test'
import type { NetworkProfile } from '../first-paint.ts'
import { WASM_INIT_MARK } from '../first-paint-startup-init.ts'
import type { RunMetrics } from '../first-paint-summary.ts'
import { appendRecord, stamp, writeRecord } from './artifacts.ts'
import { startBrowserTrace } from './browser-trace.ts'
import { recordProcess } from './placement.ts'
import { browserVersion, cells, type Unit } from './plan.ts'
import { sha256File } from './pins.ts'

export type PaintPilot = { out: string; unit: Extract<Unit, { kind: 'paint' }>; browserSha256: string }
type Asset = { path: string; transferSize: number; encodedBodySize: number; decodedBodySize: number; responseEnd: number }
type Cache = 'cold' | 'warm'

export function cacheEvidence(cold: Asset[], warm: Asset[]) {
  const wasm = (assets: Asset[]) => assets.filter(item => item.path.endsWith('.wasm'))
  const miss = wasm(cold)
  const hit = wasm(warm)
  return miss.length === 1 && hit.length === 1 && miss[0].path === hit[0].path &&
    miss[0].transferSize > 0 && miss[0].decodedBodySize > 0 && hit[0].transferSize === 0 && hit[0].decodedBodySize > 0
}

export async function paintProcessReadback(out: string, cdp: CDPSession) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
  const main = processInfo.find(record => record.type === 'browser')
  if (!main) throw new Error('Chromium did not supply its browser PID')
  for (const record of processInfo) recordProcess(out, 'client', record.id, 'chromium:' + record.type, record !== main)
  return main.id
}

export async function checkPilotBrowser(browser: Browser, pilot: PaintPilot) {
  const cdp = await browser.newBrowserCDPSession()
  const pid = await paintProcessReadback(pilot.out, cdp)
  const sha = sha256File(`/proc/${pid}/exe`)
  writeRecord(join(pilot.out, 'browser.json'), { pid, version: browser.version(), sha256: sha })
  if (browser.version() !== browserVersion || sha !== pilot.browserSha256) throw new Error('Pinned Chromium identity mismatch')
  return cdp
}

type Navigation = {
  browserCdp: CDPSession
  origin: string
  pilot: PaintPilot
  prepare: (page: Page, cache: Cache, net: NetworkProfile, trace: boolean) => Promise<void>
  measure: (page: Page, run: number) => Promise<RunMetrics>
}
type Site = { path: string; label: typeof cells[number][0] }
type Treatment = 'main' | 'trace' | 'control'

async function capture(navigation: Navigation, context: BrowserContext, site: Site, network: NetworkProfile,
  cache: Cache, run: number, treatment: Treatment) {
  const { browserCdp, origin, pilot, prepare, measure } = navigation
  const page = await context.newPage()
  const id = `${treatment}-${cells.findIndex(([path, net]) => path === site.label && net === network.label)}-${run}-${cache}`
  try {
    await prepare(page, cache, network, treatment === 'trace')
    let stopTrace
    let trace
    if (treatment === 'trace') {
      try { stopTrace = await startBrowserTrace(browserCdp, join(pilot.out, id + '.trace.json')) } catch (error) {
        trace = { error: String(error) }
      }
    }
    const start = stamp()
    let metrics: RunMetrics | undefined
    let timeout: string | undefined
    let end
    try {
      await page.goto(origin + site.path, { waitUntil: 'commit', timeout: 60_000 })
      metrics = await measure(page, run)
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error
      timeout = error.message.split('\n')[0]
    } finally {
      end = stamp()
      // A trace defect is reportable independently of the navigation's metrics.
      if (stopTrace) {
        try { trace = await stopTrace() } catch (error) { trace = { error: String(error) } }
      }
    }
    const evidence = await page.evaluate(mark => ({
      timeOrigin: performance.timeOrigin,
      fcp: performance.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime ?? null,
      wasmInitMark: performance.getEntriesByName(mark, 'mark')[0]?.startTime ?? null,
      assets: (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
        .filter(entry => /\/assets\/.*\.(?:js|css|wasm)$/.test(new URL(entry.name).pathname))
        .map(entry => ({
          path: new URL(entry.name).pathname, transferSize: entry.transferSize, encodedBodySize: entry.encodedBodySize,
          decodedBodySize: entry.decodedBodySize, responseEnd: entry.responseEnd,
        })),
    }), WASM_INIT_MARK).catch(error => {
      if (!timeout) throw error
      return { timeOrigin: null, fcp: null, wasmInitMark: null, assets: [], resourceError: String(error) }
    })
    appendRecord(join(pilot.out, 'navigations.jsonl'), {
      lane: pilot.unit.lane, id, path: site.label, network: network.label, cache, run, treatment,
      start, end, metrics, timeout, trace, ...evidence,
    })
    await paintProcessReadback(pilot.out, browserCdp)
    return evidence.assets
  } finally {
    await page.close()
  }
}

export async function collectPilotPaint(navigation: Navigation, browser: Browser, contextOptions: BrowserContextOptions,
  paths: Site[], profiles: NetworkProfile[]) {
  const { pilot } = navigation
  const pair = async (cell: number, run: number, treatment: Treatment) => {
    const [label, net] = cells[cell]
    const path = paths.find(item => item.label === label)
    const network = profiles.find(item => item.label === net)
    if (!path || !network) throw new Error('Pilot requires the fixed load routes and network profiles')
    const context = await browser.newContext(contextOptions)
    try {
      const cold = await capture(navigation, context, path, network, 'cold', run, treatment)
      const warm = await capture(navigation, context, path, network, 'warm', run, treatment)
      appendRecord(join(pilot.out, 'cache.jsonl'), { label, net, run, treatment, ok: cacheEvidence(cold, warm) })
    } finally {
      await context.close()
    }
  }
  for (const cell of pilot.unit.cellOrder) {
    for (let run = 1; run <= pilot.unit.count; run++) await pair(cell, run, 'main')
  }
  for (const treatment of pilot.unit.traceOrder ?? []) await pair(1, 1, treatment)
}
