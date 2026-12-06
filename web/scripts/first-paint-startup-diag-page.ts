import type { Page } from '@playwright/test'
import { channel, org } from '../../load/startup-1367-diag/plan.ts'
import { validReadShape, type Read } from '../../load/startup-1367-diag/browser-reads.ts'
import { diagnosticPath } from './first-paint-startup-diag-redact.ts'

export function scriptDocument(reads: Read[]) {
  return `<!doctype html><meta charset="UTF-8"><link rel="icon" href="data:,"><script>
    window.diagnosticReads = (${scriptReads.toString()})(${JSON.stringify(reads).replaceAll('<', '\\u003c')},
      ${validReadShape.toString()}, ${JSON.stringify(org)}, ${JSON.stringify(channel)});
  </script>`
}

async function scriptReads(reads: Read[], validate: typeof validReadShape, orgId: string, channelId: string) {
  const base = performance.now()
  return Promise.all(reads.map(async ({ name, path, offset }) => {
    const wait = base + offset - performance.now()
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    const start = performance.now()
    let headers: number | null = null
    let status: number | null = null
    try {
      const response = await fetch(path, { cache: 'no-store',
        headers: name === 'L' ? { 'x-fukulow-read-id': 'diag-' + crypto.randomUUID() } : {} })
      headers = performance.now()
      status = response.status
      const shape = validate(await response.json(), name, orgId, channelId)
      return { name, start, headers, parse: performance.now(), status, shape }
    } catch {
      return { name, start, headers, parse: null, status, shape: false }
    }
  }))
}

export function pageScriptResults(page: Page) {
  return page.evaluate(() => (window as unknown as { diagnosticReads: ReturnType<typeof scriptReads> }).diagnosticReads)
}

export async function installLongTasks(page: Page) {
  await page.addInitScript(() => {
    const tasks: Array<{ start: number; duration: number }> = []
    const observer = new PerformanceObserver(({ getEntries }) => {
      for (const entry of getEntries()) tasks.push({ start: entry.startTime, duration: entry.duration })
    })
    if (PerformanceObserver.supportedEntryTypes.includes('longtask')) observer.observe({ type: 'longtask', buffered: true })
    Object.assign(window, { diagnosticTasks: tasks, diagnosticTaskObserver: observer })
    performance.setResourceTimingBufferSize(2048)
  })
}

export async function pageTimings(page: Page) {
  const before = performance.now()
  const snapshot = await page.evaluate(() => {
    const scope = window as unknown as { diagnosticTasks?: Array<{ start: number; duration: number }>; diagnosticTaskObserver?: PerformanceObserver }
    const longTasks = scope.diagnosticTasks
    for (const entry of scope.diagnosticTaskObserver?.takeRecords() ?? []) {
      longTasks?.push({ start: entry.startTime, duration: entry.duration })
    }
    const navigation = performance.getEntriesByType('navigation')
    const timings = [...navigation, ...performance.getEntriesByType('resource')] as PerformanceResourceTiming[]
    return {
      now: performance.now(), timeOrigin: performance.timeOrigin,
      longTasks: PerformanceObserver.supportedEntryTypes.includes('longtask') ? longTasks ?? null : null,
      navigationPath: navigation[0]?.name ?? null,
      resolvedPath: location.pathname,
      resources: timings.map(entry => ({
        path: entry.name, type: entry.initiatorType,
        start: entry.startTime, fetchStart: entry.fetchStart, dnsStart: entry.domainLookupStart, dnsEnd: entry.domainLookupEnd,
        connectStart: entry.connectStart, connectEnd: entry.connectEnd, secureConnectionStart: entry.secureConnectionStart,
        requestStart: entry.requestStart, headers: entry.responseStart, end: entry.responseEnd,
        transfer: entry.transferSize, encoded: entry.encodedBodySize, decoded: entry.decodedBodySize,
        protocol: entry.nextHopProtocol,
      })),
      marks: ['fukulow:wasm:init-resolved', 'fukulow:startup:socket-ready', 'fukulow:startup:list-visible',
        'fukulow:startup:list-superseded', 'fukulow:startup:timeline-reread'].flatMap(name =>
        performance.getEntriesByName(name, 'mark').map(mark => ({ name, at: mark.startTime }))),
    }
  })
  const after = performance.now()
  return {
    ...snapshot, navigationPath: snapshot.navigationPath === null ? null : diagnosticPath(snapshot.navigationPath),
    resolvedPath: diagnosticPath(snapshot.resolvedPath),
    resources: snapshot.resources.map(entry => ({ ...entry, path: diagnosticPath(entry.path) })),
    calibration: { offset: (before + after) / 2 - snapshot.now, uncertainty: (after - before) / 2, before, after },
  }
}
