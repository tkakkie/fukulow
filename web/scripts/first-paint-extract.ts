import type { RelabelGeometrySample } from './first-paint-probe.ts'
import { HOT_CHANNEL_ID as hotChannelId, ORG_A_ID as orgId } from './first-paint-scenarios-summary.ts'
import { WASM_INIT_MARK, wasmInitDuration } from './first-paint-startup-init.ts'
import type { ApiTiming, RunMetrics } from './first-paint-summary.ts'
import { classifyChannelReads, type CapturedReadMark } from './read-reasons.ts'

export function computeNameUpdateLayoutShift(input: {
  relabelGeometrySamples: ReadonlyArray<RelabelGeometrySample>
}): number {
  let maxShift = 0
  for (const sample of input.relabelGeometrySamples) {
    if (Number.isFinite(sample.maxDeltaPx) && sample.maxDeltaPx > maxShift) {
      maxShift = sample.maxDeltaPx
    }
  }
  return Number(maxShift.toFixed(6))
}

export const DIRECTORY_API_PATH = '/api/v1/orgs/{org}/members'
export const AUTHOR_LOOKUP_API_PATH = '/api/v1/orgs/{org}/message-authors'

export type MilestoneProbe = {
  timelineVisibleMs: number | null
  firstNamedRowMs: number | null
  wsSubscribedMs: number | null
  fcpMs: number | null
  timelinePaintedMs: number | null
  apiCalls: ReadonlyArray<{ method: string; path: string }>
}

export function isPrimaryMilestonesReady(s: MilestoneProbe): boolean {
  return (
    s.timelineVisibleMs !== null &&
    s.wsSubscribedMs !== null &&
    s.fcpMs !== null &&
    s.timelinePaintedMs !== null
  )
}

export function isDiagnosticMilestonesReady(s: MilestoneProbe): boolean {
  const directoryStarted = s.apiCalls.some((c) => c.method === 'GET' && c.path === DIRECTORY_API_PATH)
  return s.firstNamedRowMs !== null && directoryStarted
}

export function findDiagnosticStarts(
  apiCalls: ReadonlyArray<{ method: string; path: string; start: number }>,
): { directoryStartMs: number | null; authorLookupStartMs: number | null } {
  const directoryCall = apiCalls.find((c) => c.method === 'GET' && c.path === DIRECTORY_API_PATH)
  const authorLookupCall = apiCalls.find((c) => c.method === 'POST' && c.path === AUTHOR_LOOKUP_API_PATH)
  return {
    directoryStartMs: directoryCall ? directoryCall.start : null,
    authorLookupStartMs: authorLookupCall ? authorLookupCall.start : null,
  }
}

export async function waitForPageMilestones(
  page: Pick<import('@playwright/test').Page, 'waitForFunction'>,
  options: { primaryTimeoutMs?: number; diagnosticTimeoutMs?: number } = {},
): Promise<number> {
  const primaryTimeoutMs = options.primaryTimeoutMs ?? 60_000
  const diagnosticTimeoutMs = options.diagnosticTimeoutMs ?? 5_000
  await page.waitForFunction(
    () => {
      const s = (window as unknown as { __fp345?: MilestoneProbe }).__fp345
      if (!s) return false
      if (s.fcpMs === null) {
        const fcpEntry = performance.getEntriesByName('first-contentful-paint')[0]
        if (fcpEntry) s.fcpMs = fcpEntry.startTime
      }
      return (
        s.timelineVisibleMs !== null &&
        s.wsSubscribedMs !== null &&
        s.fcpMs !== null &&
        s.timelinePaintedMs !== null
      )
    },
    undefined,
    { timeout: primaryTimeoutMs },
  )
  // Record named-row and deferred directory diagnostics separately with one shared end-to-end
  // non-fatal budget so an unresolved sender or stalled directory response never blocks a usable FCP/Timeline sample.
  const diagnosticDeadline = Date.now() + diagnosticTimeoutMs
  try {
    await page.waitForFunction(
      (directoryPath) => {
        const s = (window as unknown as { __fp345?: MilestoneProbe }).__fp345
        if (!s) return false
        const directoryStarted = s.apiCalls.some((c) => c.method === 'GET' && c.path === directoryPath)
        return s.firstNamedRowMs !== null && directoryStarted
      },
      DIRECTORY_API_PATH,
      { timeout: Math.max(1, diagnosticDeadline - Date.now()) },
    )
  } catch {
    // Keep the usable FCP/Timeline sample even if diagnostics do not settle within the bounded wait.
  }
  return Math.max(0, diagnosticDeadline - Date.now())
}

// Playwright serializes this function for evaluation in the page.
export async function extractRunMetricsInPage(args: {
  run: number
  expectedOrg: string
  expectedChannel: string
  settleTimeoutMs: number
  wasmInitMark?: string
}): Promise<
  Omit<RunMetrics, 'directoryStartMs' | 'authorLookupStartMs' | 'channelReads'> & {
    channelReadMarks: CapturedReadMark[] | null
    wasmResponseEnd?: number
    wasmInitResolved?: number
  }
> {
  type RawApiCall = {
    seq: number
    method: string
    path: string
    search?: string
    readId?: string | null
    label: string
    start: number
    headersEnd: number
    end: number | null
    status: number
    latestEndedBefore: string | null
    done: Promise<void>
  }
  const s = (
    window as unknown as {
      __fp345: {
        appMountMs: number
        fcpMs: number
        timelineVisibleMs: number
        timelinePaintedMs: number
        firstPlaceholderRowMs?: number | null
        firstNamedRowMs: number | null
        lastNameUpdateMs?: number | null
        lastNameUpdatePaintedMs?: number | null
        relabelGeometrySamples?: RelabelGeometrySample[]
        relabelGeometryExcluded?: { detached: number; zeroRect: number }
        wsConnectStartMs: number
        wsOpenMs: number
        wsSubscribeSentMs: number
        wsSubscribedMs: number
        apiCalls: RawApiCall[]
      }
    }
  ).__fp345

  // Snapshot requests and read-reason marks at the exact same cutoff before the settle wait,
  // so labelled reads issued during the settle wait never become orphan marks.
  const trackedCalls = [...s.apiCalls]
  let channelReadMarks: CapturedReadMark[] | null = null
  let wasmInitResolved: number | undefined
  try {
    if (typeof performance !== 'undefined' && typeof performance.getEntriesByName === 'function') {
      if (args.wasmInitMark !== undefined) {
        wasmInitResolved = performance.getEntriesByName(args.wasmInitMark, 'mark')[0]?.startTime
      }
      channelReadMarks = performance.getEntriesByName('fukulow:read:channels', 'mark').map((entry) => {
        const detail = (entry as PerformanceMark).detail as { id?: unknown; reasons?: unknown } | null | undefined
        return {
          id: detail?.id ?? null,
          reasons: detail?.reasons ?? null,
        }
      })
    }
  } catch {
    channelReadMarks = null
  }
  if (args.settleTimeoutMs > 0 && trackedCalls.some((c) => c.end === null)) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(trackedCalls.map((c) => c.done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, args.settleTimeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
  const jsResources = resources.filter((r) => r.name.includes('/assets/') && r.name.endsWith('.js'))
  const cssResources = resources.filter((r) => r.name.includes('/assets/') && r.name.endsWith('.css'))
  const wasmResources = resources.filter((r) => r.name.includes('/assets/') && r.name.endsWith('.wasm'))
  const jsEndMs = jsResources.length > 0 ? Math.max(...jsResources.map((r) => r.responseEnd)) : 0
  const cssEndMs = cssResources.length > 0 ? Math.max(...cssResources.map((r) => r.responseEnd)) : 0
  const wasmEndMs = wasmResources.length > 0 ? Math.max(...wasmResources.map((r) => r.responseEnd)) : 0
  const assetsEndMs = Math.max(jsEndMs, cssEndMs, wasmEndMs)
  const assetsTransferBytes = [...jsResources, ...cssResources, ...wasmResources].reduce(
    (sum, r) => sum + (r.transferSize ?? 0),
    0,
  )

  const usedResourceIndices = new Set<number>()
  const apiCalls: ApiTiming[] = trackedCalls.map((c) => {
    const end = c.end ?? performance.now()
    let transferBytes = 0
    for (let idx = 0; idx < resources.length; idx++) {
      if (usedResourceIndices.has(idx)) continue
      const r = resources[idx]
      const rPath = new URL(r.name, window.location.origin).pathname
        .replaceAll(args.expectedOrg, '{org}')
        .replaceAll(args.expectedChannel, '{channel}')
      if (rPath === c.path) {
        usedResourceIndices.add(idx)
        transferBytes = r.transferSize ?? 0
        break
      }
    }
    return {
      seq: c.seq,
      method: c.method,
      path: c.path,
      search: c.search ?? '',
      readId: c.readId ?? null,
      label: c.label,
      start: Number(c.start.toFixed(2)),
      headersEnd: Number(c.headersEnd.toFixed(2)),
      end: Number(end.toFixed(2)),
      duration: Number((end - c.start).toFixed(2)),
      transferBytes,
      status: c.status,
      latestEndedBefore: c.latestEndedBefore,
      startedBeforeTimeline: c.start <= s.timelineVisibleMs,
      completedBeforeTimeline: c.end !== null && c.end <= s.timelineVisibleMs,
    }
  })

  // Time order only: each link is the latest API request that ended before the next one started.
  // It does not prove that a request waited for that response; actual dependencies come from the source.
  const byLabel = new Map(apiCalls.map((c) => [c.label, c]))
  const timelineCall = apiCalls.find((c) => c.path.endsWith('/timeline'))
  const chain: string[] = []
  let cursor: ApiTiming | undefined = timelineCall
  while (cursor) {
    chain.unshift(cursor.label)
    cursor = cursor.latestEndedBefore ? byLabel.get(cursor.latestEndedBefore) : undefined
  }

  if (
    s.lastNameUpdateMs != null &&
    s.lastNameUpdatePaintedMs == null &&
    typeof requestAnimationFrame === 'function'
  ) {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
  }

  let nameUpdateLayoutShift = 0
  if (Array.isArray(s.relabelGeometrySamples)) {
    for (const sample of s.relabelGeometrySamples) {
      if (Number.isFinite(sample.maxDeltaPx) && sample.maxDeltaPx > nameUpdateLayoutShift) {
        nameUpdateLayoutShift = sample.maxDeltaPx
      }
    }
    nameUpdateLayoutShift = Number(nameUpdateLayoutShift.toFixed(6))
  }

  return {
    run: args.run,
    ttfbMs: Number((nav?.responseStart ?? 0).toFixed(2)),
    htmlEndMs: Number((nav?.responseEnd ?? 0).toFixed(2)),
    htmlTransferBytes: nav?.transferSize ?? 0,
    fcpMs: Number(s.fcpMs.toFixed(2)),
    blankScreenMs: Number(s.fcpMs.toFixed(2)),
    jsEndMs: Number(jsEndMs.toFixed(2)),
    cssEndMs: Number(cssEndMs.toFixed(2)),
    wasmEndMs: Number(wasmEndMs.toFixed(2)),
    wasmResponseEnd: wasmResources.length === 1 ? wasmResources[0].responseEnd : undefined,
    wasmInitResolved,
    assetsEndMs: Number(assetsEndMs.toFixed(2)),
    assetsTransferBytes,
    appMountMs: Number(s.appMountMs.toFixed(2)),
    wsConnectStartMs: Number(s.wsConnectStartMs.toFixed(2)),
    wsOpenMs: Number(s.wsOpenMs.toFixed(2)),
    wsSubscribeSentMs: Number(s.wsSubscribeSentMs.toFixed(2)),
    wsSubscribedMs: Number(s.wsSubscribedMs.toFixed(2)),
    timelineVisibleMs: Number(s.timelineVisibleMs.toFixed(2)),
    timelinePaintedMs: Number(s.timelinePaintedMs.toFixed(2)),
    firstNamedRowMs: s.firstNamedRowMs !== null ? Number(s.firstNamedRowMs.toFixed(2)) : null,
    nameUpdateLayoutShift,
    relabelGeometryExcluded: s.relabelGeometryExcluded
      ? {
          detached: Number(s.relabelGeometryExcluded.detached) || 0,
          zeroRect: Number(s.relabelGeometryExcluded.zeroRect) || 0,
        }
      : { detached: 0, zeroRect: 0 },
    apiCalls,
    channelReadMarks,
    timingChain: chain,
  }
}

export async function collectRunMetrics(
  page: Pick<import('@playwright/test').Page, 'waitForFunction' | 'evaluate'>,
  options: {
    runNumber: number
    expectedOrg?: string
    expectedChannel?: string
    primaryTimeoutMs?: number
    diagnosticTimeoutMs?: number
  },
): Promise<RunMetrics> {
  const remainingDiagnosticMs = await waitForPageMilestones(page, {
    primaryTimeoutMs: options.primaryTimeoutMs,
    diagnosticTimeoutMs: options.diagnosticTimeoutMs,
  })
  const { channelReadMarks, wasmResponseEnd, wasmInitResolved, ...rawMetrics } = await page.evaluate(extractRunMetricsInPage, {
    run: options.runNumber,
    expectedOrg: options.expectedOrg ?? orgId,
    expectedChannel: options.expectedChannel ?? hotChannelId,
    settleTimeoutMs: remainingDiagnosticMs,
    wasmInitMark: WASM_INIT_MARK,
  })
  const { directoryStartMs, authorLookupStartMs } = findDiagnosticStarts(rawMetrics.apiCalls)
  const channelReads = classifyChannelReads(rawMetrics.apiCalls, channelReadMarks)
  return {
    ...rawMetrics,
    ...(wasmInitResolved === undefined ? {} : { wasmInitMs: wasmInitDuration(wasmInitResolved, wasmResponseEnd) }),
    directoryStartMs,
    authorLookupStartMs,
    channelReads,
  }
}
