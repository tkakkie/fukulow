// Issue #345 first-paint and timeline-ready waterfall measurement.
// Reproducible one-line command from the repository root:
//   node web/scripts/first-paint.ts
import { execFileSync } from 'node:child_process'
import { createHash, randomInt, randomUUID, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as tlsConnect, type DetailedPeerCertificate } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { chromium, request as pwRequest } from '@playwright/test'
import { PREFETCH_REQUIRE_AUTHOR_LOOKUP, prefetchCell } from '../../load/first-paint-prefetch-config.ts'
import { prefetchHostFilename, type RunHost } from '../../load/first-paint-1343-host-record.ts'
import { readPrefetchBrowser, readPrefetchHostBoundary, readPrefetchPlacement } from './first-paint-prefetch-host.ts'
import { applyChannelFirstVisitSetup, verifyChannelFirstVisitSetup } from './first-paint-channel-first-visit-setup.ts'
import { formatFirstVisitBodyBytesMarkdown } from './first-paint-channel-first-visit-sizes.ts'
import { collectAccessSwitchBackCells, validateAccessSwitchBackConfig } from './first-paint-switch-back-cells.ts'
import { WASM_INIT_MARK, wasmInitDuration } from './first-paint-startup-init.ts'
import { collectStartupFaultCells, primeStartupCache, startupCaptureConfig } from './first-paint-startup-cells.ts'
import { startStartupProxy } from './first-paint-startup-fault.ts'
import type { StartupFetch } from './first-paint-startup-path.ts'
import type { StartupReadAbort } from './first-paint-startup-requests.ts'
import type { PaintPilot } from './wasm-cap-pilot/paint.ts'
import { PRIVATE_CHANNEL_ID, SEED_OWNER_EMAIL } from './first-paint-switch-back-fixture.ts'
import {
  classifyChannelReads,
  type CapturedReadMark,
} from './read-reasons.ts'
import {
  buildLoadReport,
  summarizeCell,
  type ApiTiming,
  type CellSummary,
  type NetworkProfileLabel,
  type RunMetrics,
} from './first-paint-summary.ts'
import {
  measureChannelFirstVisitRun,
  measureOrgSwitchRun,
  measureSwitchBackRun,
  verifySwitchBackExpectedRowCount,
} from './first-paint-scenarios.ts'
import {
  ORG_B_MEMBER_SETUP_SQL,
  SCENARIO_WARMUP_RUNS,
  SWITCH_BACK_CHANNEL_2_ID,
  SWITCH_BACK_FIXTURE_HELD_ROWS,
  SWITCH_BACK_FIXTURE_SOURCE,
  buildScenarioDataset,
  isAccessSwitchBackScenario,
  parseRequireAuthorLookup,
  parseScenario,
  summarizeChannelFirstVisitCell,
  summarizeOrgSwitchCell,
  summarizeSwitchBackCell,
  type ChannelFirstVisitCellSummary,
  type ChannelFirstVisitRunMetrics,
  type OrgSwitchCellSummary,
  type OrgSwitchRunMetrics,
  type SwitchBackCellSummary,
  type SwitchBackRunMetrics,
} from './first-paint-scenarios-summary.ts'

export {
  summarizeCell,
  type ApiTiming,
  type CellSummary,
  type NetworkProfileLabel,
  type PercentileSummary,
  type RunMetrics,
} from './first-paint-summary.ts'
export { parseScenario, type FirstPaintScenario } from './first-paint-scenarios-summary.ts'

const external = process.env.FIRST_PAINT_EXTERNAL === '1'
const targetDomain = process.env.FIRST_PAINT_DOMAIN ?? 'localhost'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const outDir = resolve(process.env.FIRST_PAINT_OUT ?? join(tmpdir(), 'fukulow-345'))
const project = process.env.FIRST_PAINT_PROJECT ?? (external ? process.env.LOAD_PROJECT! : 'fukulow-fp345')
const profile = external ? process.env.LOAD_PROXY ?? 'caddy' : 'caddy'
const runsPerCell = Number(process.env.FIRST_PAINT_RUNS ?? '10')
const warmupRuns = Number(process.env.FIRST_PAINT_WARMUP ?? '12')
const orgId = '00000000-0000-4000-8000-00000000000a'
// md5('chan-a-1')::uuid from load/hot-plans/seed.sql (100,000 Messages, 2,000 Topics)
const hotChannelId = '386df2c5-c664-ee3d-2a08-b1c9f0a0275c'
const memberEmail = 'm2@a.invalid'
const memberPassword = `fp345-test-only-${randomUUID()}`

// Exact CDP network profile: 150 ms RTT, 1.6 Mbps (200,000 B/s) down, 750 kbps (93,750 B/s) up.
const cdpThrottleProfile = {
  name: '150 ms RTT, 1.6 Mbps (200,000 B/s) down, 750 kbps (93,750 B/s) up',
  offline: false,
  latency: 150,
  downloadThroughput: 200_000,
  uploadThroughput: 93_750,
} as const
const viewport = { width: 1280, height: 800 } as const

export type NetworkProfile = {
  label: NetworkProfileLabel
  rttMs: number | null
  cdp: {
    offline: false
    latency: number
    downloadThroughput: number
    uploadThroughput: number
  } | null
}

export function parseNetworkProfiles(rawRttList: string | undefined): NetworkProfile[] {
  const trimmed = rawRttList?.trim()
  if (!trimmed) {
    return [
      { label: 'unthrottled', rttMs: null, cdp: null },
      {
        label: 'throttled',
        rttMs: cdpThrottleProfile.latency,
        cdp: {
          offline: cdpThrottleProfile.offline,
          latency: cdpThrottleProfile.latency,
          downloadThroughput: cdpThrottleProfile.downloadThroughput,
          uploadThroughput: cdpThrottleProfile.uploadThroughput,
        },
      },
    ]
  }
  const seen = new Set<number>()
  const profiles: NetworkProfile[] = []
  for (const token of trimmed.split(',')) {
    const part = token.trim()
    if (!/^\d+$/.test(part)) {
      throw new Error(`Invalid FIRST_PAINT_RTT_MS value "${part}"; expected comma-separated non-negative integers (e.g. 0,80,250).`)
    }
    const rttMs = Number(part)
    if (seen.has(rttMs)) continue
    seen.add(rttMs)
    profiles.push({
      label: `rtt-${rttMs}ms`,
      rttMs,
      cdp: rttMs === 0 ? null : { offline: false, latency: rttMs, downloadThroughput: -1, uploadThroughput: -1 },
    })
  }
  return profiles
}

export type RelabelGeometrySample = {
  bodyOffsetDeltaPx: number
  metaHeightDeltaPx: number
  rowHeightDeltaPx: number
  maxDeltaPx: number
}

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

export function resolveArmSourceSha(options: {
  prebuiltImage: string | undefined
  explicitSourceSha: string | undefined
  inspectImageRevision: () => string | null
  checkoutSha: string
}): string {
  const explicit = options.explicitSourceSha?.trim()
  if (explicit) return explicit
  const prebuilt = options.prebuiltImage?.trim()
  if (prebuilt) {
    const fromImage = options.inspectImageRevision()?.trim()
    if (fromImage && fromImage !== '<no value>') return fromImage
    throw new Error(
      `Prebuilt image "${prebuilt}" has no org.opencontainers.image.revision label; set FIRST_PAINT_SOURCE_SHA explicitly instead of falling back to the checkout SHA.`,
    )
  }
  return options.checkoutSha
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

export function installFirstPaintProbe({
  expectedOrg,
  expectedChannel,
  trackAccessRefresh = false,
  notifyStartupTimeline = false,
  trackPrefetch = false,
  markPilotTimeline = false,
}: {
  expectedOrg: string
  expectedChannel: string
  trackAccessRefresh?: boolean
  notifyStartupTimeline?: boolean
  trackPrefetch?: boolean
  markPilotTimeline?: boolean
}): void {
  type RawApiCall = {
    seq: number
    method: string
    path: string
    rawPathname: string
    search: string
    readId: string | null
    label: string
    start: number
    headersEnd: number
    bodyReadEnd?: number
    abortedAt?: number
    end: number | null
    status: number
    latestEndedBefore: string | null
    done: Promise<void>
    bodySizeInput?: { url: string; requestBody?: string | number }
  }
  type BeginPhaseOptions = {
    expectedOrg: string
    expectedChannel?: string | null
    templateAnyChannel?: boolean
    expectedUrlPrefix?: string | null
    trackSkeleton?: boolean
    snapshotPreviousRows?: boolean
    switchBackExpectedRowCount?: number | null
    captureApiBodySizes?: boolean
  }
  let currentExpectedOrg = expectedOrg
  let currentExpectedChannel: string | null = expectedChannel
  let templateAnyChannel = false
  let expectedUrlPrefix: string | null = null
  let ignoreMessageIds: Set<string> | null = null
  let positioningSeen = false
  let trackSkeleton = false
  let captureApiBodySizes = false
  let switchBackExpectedRowCount: number | null = null
  let phaseEpoch = 0
  let pendingSwitchBackPaintRaf = false
  let accessRefreshHold: Promise<void> | undefined
  let releaseAccessRefresh = () => {}
  const pendingAccessRefreshes = new Set<RawApiCall>()
  let accessRefreshesBeforeHold: RawApiCall[] = []

  const state = {
    appMountMs: null as number | null,
    fcpMs: null as number | null,
    timelineVisibleMs: null as number | null,
    timelinePaintedMs: null as number | null,
    firstRowMs: null as number | null,
    firstPlaceholderRowMs: null as number | null,
    firstNamedRowMs: null as number | null,
    skeletonSeen: false,
    phaseStartMs: 0,
    phaseApiStartIndex: 0,
    lastNameUpdateMs: null as number | null,
    lastNameUpdatePaintedMs: null as number | null,
    relabelGeometrySamples: [] as RelabelGeometrySample[],
    relabelGeometryExcluded: { detached: 0, zeroRect: 0 },
    wsConnectStartMs: null as number | null,
    wsOpenMs: null as number | null,
    positioningReleasedMs: null as number | null,
    wsSubscribeSentMs: null as number | null,
    wsSubscribedMs: null as number | null,
    lastRoleInvalidationMs: null as number | null,
    apiCalls: [] as RawApiCall[],
    checkDom: () => {},
    beginPhase: (_opts: BeginPhaseOptions) => 0,
    holdAccessRefresh: () => {
      if (!accessRefreshHold) {
        // Drain requests already sent so none can complete between the two clicks.
        accessRefreshesBeforeHold = [...pendingAccessRefreshes]
        accessRefreshHold = new Promise<void>((resolve) => { releaseAccessRefresh = resolve })
      }
      return accessRefreshesBeforeHold.every((call) => !pendingAccessRefreshes.has(call))
    },
    releaseAccessRefresh: () => {
      releaseAccessRefresh()
      accessRefreshHold = undefined
      releaseAccessRefresh = () => {}
      accessRefreshesBeforeHold = []
    },
  }
  const startupEvidence = notifyStartupTimeline ? window as unknown as {
    __fpStartupRead?: (index: number, observed: StartupFetch) => Promise<void>
    __fpStartupReadAbort?: (abort: StartupReadAbort) => Promise<void>
    __fpStartupSubscribed?: (ms: number) => Promise<void>
  } : undefined
  let startupReadIndex = 0
  Object.assign(window, { __fp345: state })

  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.name === 'first-contentful-paint' && state.fcpMs === null) {
        state.fcpMs = entry.startTime
      }
    }
  }).observe({ type: 'paint', buffered: true })

  type TrackedRowGeometry = {
    isPlaceholder: boolean
    rowHeight: number
    metaHeight: number
    contentOffset: number
  }
  const trackedRows = new WeakMap<Element, TrackedRowGeometry>()

  const isZeroRect = (rect: DOMRect | null): boolean =>
    !rect ||
    !Number.isFinite(rect.height) ||
    rect.height <= 0 ||
    (typeof rect.width === 'number' && (!Number.isFinite(rect.width) || rect.width <= 0))

  const measureRowGeometry = (
    row: Element,
  ):
    | { ok: true; rowHeight: number; metaHeight: number; contentOffset: number }
    | { ok: false; reason: 'detached' | 'zeroRect' } => {
    if ('isConnected' in row && !row.isConnected) {
      return { ok: false, reason: 'detached' }
    }
    const rowRect = typeof row.getBoundingClientRect === 'function' ? row.getBoundingClientRect() : null
    const meta = row.querySelector('.ui-message-row__meta')
    const content = row.querySelector('.ui-message-row__content')
    const metaRect = meta && typeof meta.getBoundingClientRect === 'function' ? meta.getBoundingClientRect() : null
    const contentRect = content && typeof content.getBoundingClientRect === 'function' ? content.getBoundingClientRect() : null
    if (isZeroRect(rowRect) || isZeroRect(metaRect) || isZeroRect(contentRect)) {
      return { ok: false, reason: 'zeroRect' }
    }
    const rowHeight = rowRect!.height
    const metaHeight = metaRect!.height
    const contentOffset =
      Number.isFinite(contentRect!.top) && Number.isFinite(rowRect!.top)
        ? contentRect!.top - rowRect!.top
        : 0
    return { ok: true, rowHeight, metaHeight, contentOffset }
  }

  const isVisibleRow = (el: Element): boolean => {
    if (
      el.closest(
        '[inert], [aria-busy="true"], [hidden], [aria-hidden="true"], .timeline-scroll--positioning, .topic-view__scroll--positioning',
      )
    ) {
      return false
    }
    if (typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el)
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
        return false
      }
    }
    return true
  }

  const isVisibleSkeleton = (el: Element): boolean => {
    if ('isConnected' in el && !el.isConnected) return false
    if (el.closest('[hidden], [aria-hidden="true"]')) return false
    if (typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el)
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
        return false
      }
    }
    return true
  }

  const isInViewportNonZero = (el: Element): boolean => {
    if ('isConnected' in el && !el.isConnected) return false
    if (typeof el.getBoundingClientRect !== 'function') return true
    const rect = el.getBoundingClientRect()
    if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
      return false
    }
    const vw = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : Number.POSITIVE_INFINITY
    const vh = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : Number.POSITIVE_INFINITY
    return rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw
  }

  const isIgnoredRow = (el: Element): boolean => {
    if (!ignoreMessageIds || ignoreMessageIds.size === 0) return false
    const msgId = el.getAttribute('data-message-id') ?? el.closest('[data-message-id]')?.getAttribute('data-message-id')
    return msgId !== null && msgId !== undefined && ignoreMessageIds.has(msgId)
  }

  const getNonZeroRect = (el: Element): DOMRect | null => {
    if ('isConnected' in el && !el.isConnected) return null
    if (typeof el.getBoundingClientRect !== 'function') return null
    const rect = el.getBoundingClientRect()
    if (
      !rect ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height) ||
      rect.width <= 0 ||
      rect.height <= 0
    ) {
      return null
    }
    return rect
  }

  const rectIntersects = (rect: DOMRect, bounds: DOMRect): boolean =>
    rect.bottom > bounds.top &&
    rect.top < bounds.bottom &&
    rect.right > bounds.left &&
    rect.left < bounds.right

  const cssPx = (value: string | undefined): number => {
    const n = Number.parseFloat(value ?? '')
    return Number.isFinite(n) ? n : 0
  }

  // The Timeline is virtualized (VirtualRows), so only the rows near the scrollport are mounted.
  // setSize is the largest aria-setsize on a counted row; coversScrollport is true when the counted
  // rows span the visible list area, allowing one row gap of slack at each edge.
  const countMainTimelineRows = (): {
    renderedCount: number
    intersectingCount: number
    setSize: number
    coversScrollport: boolean
  } => {
    const none = { renderedCount: 0, intersectingCount: 0, setSize: 0, coversScrollport: false }
    const scrollEl = document.querySelector('#main-content .timeline-scroll')
    if (!scrollEl || ('isConnected' in scrollEl && !scrollEl.isConnected)) return none
    const scrollRect = getNonZeroRect(scrollEl)
    if (!scrollRect) return none
    const msgRows = Array.from(scrollEl.querySelectorAll('.timeline-list [data-message-id]'))
    let renderedCount = 0
    let intersectingCount = 0
    let setSize = 0
    let minTop = Number.POSITIVE_INFINITY
    let maxBottom = Number.NEGATIVE_INFINITY
    for (const el of msgRows) {
      if (isIgnoredRow(el) || !isVisibleRow(el)) continue
      const rect = getNonZeroRect(el)
      if (!rect) continue
      renderedCount += 1
      if (rectIntersects(rect, scrollRect)) {
        intersectingCount += 1
      }
      const size = Number.parseInt(el.getAttribute('aria-setsize') ?? '', 10)
      if (Number.isFinite(size) && size > setSize) setSize = size
      if (rect.top < minTop) minTop = rect.top
      if (rect.bottom > maxBottom) maxBottom = rect.bottom
    }
    let padTop = 0
    let padBottom = 0
    let scrollGap = 0
    let slack = 0
    if (typeof window.getComputedStyle === 'function') {
      const scrollStyle = window.getComputedStyle(scrollEl)
      padTop = cssPx(scrollStyle?.paddingTop)
      padBottom = cssPx(scrollStyle?.paddingBottom)
      scrollGap = cssPx(scrollStyle?.rowGap)
      const list = scrollEl.querySelector('.timeline-list')
      if (list) slack = cssPx(window.getComputedStyle(list)?.rowGap)
    }
    slack += 4
    let rowsTop = scrollRect.top + padTop
    const older = scrollEl.querySelector('.timeline-older')
    const olderRect = older?.parentElement === scrollEl && isVisibleRow(older) ? getNonZeroRect(older) : null
    // The Older control precedes the list inside the scrollport. When visible
    // at the top edge, it occupies space the virtualized rows can't fill.
    if (olderRect && olderRect.top <= rowsTop + slack && rectIntersects(olderRect, scrollRect)) {
      rowsTop = Math.max(rowsTop, olderRect.bottom + scrollGap)
    }
    const coversScrollport =
      renderedCount > 0 &&
      minTop <= rowsTop + slack &&
      maxBottom >= scrollRect.bottom - padBottom - slack
    return { renderedCount, intersectingCount, setSize, coversScrollport }
  }

  const isSkeletonRendered = (): boolean => {
    const skeletons = document.querySelectorAll(
      '#main-content .ui-skeleton, #main-content [aria-label="メッセージを読み込み中"]',
    )
    return Array.from(skeletons).some(isVisibleSkeleton)
  }

  const isMainTimelineLoading = (): boolean => {
    const targetTimelinePathname =
      currentExpectedOrg && currentExpectedChannel
        ? `/api/v1/orgs/${currentExpectedOrg}/channels/${currentExpectedChannel}/timeline`
        : null
    for (let i = 0; i < state.apiCalls.length; i++) {
      const c = state.apiCalls[i]
      if (c.method !== 'GET' || c.end !== null) continue
      if (targetTimelinePathname !== null) {
        if (c.rawPathname === targetTimelinePathname) return true
      } else if (c.path === '/api/v1/orgs/{org}/channels/{channel}/timeline') {
        return true
      }
    }
    const main = document.getElementById('main-content')
    if (main) {
      if (main.getAttribute('aria-busy') === 'true') return true
      const loadingEl = main.querySelector(
        '.timeline-section[aria-busy="true"], .timeline-scroll[aria-busy="true"], .timeline-scroll[inert], .timeline-scroll--positioning, .timeline-older button[disabled]',
      )
      if (loadingEl) return true
    }
    return false
  }

  const isSwitchBackReadyNow = (): boolean => {
    if (switchBackExpectedRowCount === null) return false
    if (expectedUrlPrefix !== null) {
      const currentPath = window.location?.pathname ?? ''
      if (!currentPath.startsWith(expectedUrlPrefix)) return false
    }
    const { renderedCount, intersectingCount, setSize, coversScrollport } = countMainTimelineRows()
    // All expected rows mounted, or the list holds them all and its mounted window fills the scrollport.
    const hasExpectedRows =
      switchBackExpectedRowCount === 0
        ? true
        : intersectingCount > 0 &&
          (renderedCount >= switchBackExpectedRowCount ||
            (setSize >= switchBackExpectedRowCount && coversScrollport))
    return hasExpectedRows && !isSkeletonRendered() && !isMainTimelineLoading()
  }

  const checkDom = () => {
    if (state.appMountMs === null) {
      const app = document.getElementById('app')
      if (app && app.childElementCount > 0) state.appMountMs = performance.now()
    }
    if (trackSkeleton && !state.skeletonSeen && state.firstRowMs === null) {
      if (isSkeletonRendered()) {
        state.skeletonSeen = true
      }
    }
    if (expectedUrlPrefix !== null) {
      const currentPath = window.location?.pathname ?? ''
      if (!currentPath.startsWith(expectedUrlPrefix)) return
      if (trackPrefetch && state.positioningReleasedMs === null) {
        if (document.querySelector('#main-content .timeline-scroll--positioning')) positioningSeen = true
        else if (positioningSeen) state.positioningReleasedMs = performance.now()
      }
      if (state.firstRowMs === null) {
        if (switchBackExpectedRowCount !== null) {
          if (isSwitchBackReadyNow() && !pendingSwitchBackPaintRaf) {
            pendingSwitchBackPaintRaf = true
            const epoch = phaseEpoch
            requestAnimationFrame(() => {
              if (epoch !== phaseEpoch) return
              pendingSwitchBackPaintRaf = false
              if (state.timelinePaintedMs !== null) return
              if (!isSwitchBackReadyNow()) return
              const paintedNow = performance.now()
              if (state.firstRowMs === null) {
                state.firstRowMs = paintedNow
              }
              state.timelinePaintedMs = paintedNow
            })
          }
        } else {
          const msgRows = document.querySelectorAll('#main-content [data-message-id]')
          if (Array.from(msgRows).some((el) => !isIgnoredRow(el) && isVisibleRow(el) && isInViewportNonZero(el))) {
            state.firstRowMs = performance.now()
            if (state.timelinePaintedMs === null) {
              const epoch = phaseEpoch
              requestAnimationFrame(() => {
                if (epoch !== phaseEpoch) return
                if (state.timelinePaintedMs === null) state.timelinePaintedMs = performance.now()
              })
            }
          }
        }
      }
    }
    if (state.timelineVisibleMs === null) {
      const items = document.querySelectorAll('.timeline-list .timeline-list__item')
      if (Array.from(items).some((el) => !isIgnoredRow(el) && isVisibleRow(el))) {
        state.timelineVisibleMs = performance.now()
        if (markPilotTimeline) performance.mark('fukulow:pilot:timeline-visible', { startTime: state.timelineVisibleMs })
        if (notifyStartupTimeline) window.dispatchEvent(new Event('first-paint-startup-timeline'))
        if (switchBackExpectedRowCount === null) {
          const epoch = phaseEpoch
          requestAnimationFrame(() => {
            if (epoch !== phaseEpoch) return
            if (state.timelinePaintedMs === null) state.timelinePaintedMs = performance.now()
          })
        }
      }
    }
    // Track each row element through メンバー -> named and retain numeric geometry deltas only.
    const rows = document.querySelectorAll('.timeline-list .timeline-list__item')
    for (const row of Array.from(rows)) {
      if (isIgnoredRow(row)) continue
      const sender = row.querySelector('.ui-message-row__sender')
      if (!sender || !isVisibleRow(sender)) continue
      const text = (sender.textContent ?? '').trim()
      const isPlaceholder = text === 'メンバー'
      const isNamed = !isPlaceholder && text.length > 0
      if (!isPlaceholder && !isNamed) continue
      if (isPlaceholder && state.firstPlaceholderRowMs === null) {
        state.firstPlaceholderRowMs = performance.now()
      }
      if (isNamed && state.firstNamedRowMs === null) {
        state.firstNamedRowMs = performance.now()
      }
      const prev = trackedRows.get(row)
      if (!prev) {
        const measured = measureRowGeometry(row)
        if (measured.ok) {
          trackedRows.set(row, {
            isPlaceholder,
            rowHeight: measured.rowHeight,
            metaHeight: measured.metaHeight,
            contentOffset: measured.contentOffset,
          })
        }
      } else if (prev.isPlaceholder && isNamed) {
        const after = measureRowGeometry(row)
        if (!after.ok) {
          state.relabelGeometryExcluded[after.reason] += 1
          trackedRows.delete(row)
          continue
        }
        const deltaFrom = (curr: { rowHeight: number; metaHeight: number; contentOffset: number }): RelabelGeometrySample => {
          const bodyOffsetDeltaPx = Number(Math.abs(curr.contentOffset - prev.contentOffset).toFixed(6))
          const metaHeightDeltaPx = Number(Math.abs(curr.metaHeight - prev.metaHeight).toFixed(6))
          const rowHeightDeltaPx = Number(Math.abs(curr.rowHeight - prev.rowHeight).toFixed(6))
          const maxDeltaPx = Number(Math.max(bodyOffsetDeltaPx, metaHeightDeltaPx, rowHeightDeltaPx).toFixed(6))
          return { bodyOffsetDeltaPx, metaHeightDeltaPx, rowHeightDeltaPx, maxDeltaPx }
        }
        const sample = deltaFrom(after)
        state.relabelGeometrySamples.push(sample)
        trackedRows.set(row, {
          isPlaceholder: false,
          rowHeight: after.rowHeight,
          metaHeight: after.metaHeight,
          contentOffset: after.contentOffset,
        })
        state.lastNameUpdateMs = performance.now()
        state.lastNameUpdatePaintedMs = null
        requestAnimationFrame(() => {
          const painted = measureRowGeometry(row)
          if (!painted.ok) {
            state.relabelGeometryExcluded[painted.reason] += 1
            const idx = state.relabelGeometrySamples.indexOf(sample)
            if (idx !== -1) state.relabelGeometrySamples.splice(idx, 1)
            state.lastNameUpdatePaintedMs = performance.now()
            return
          }
          const paintedDelta = deltaFrom(painted)
          sample.bodyOffsetDeltaPx = Math.max(sample.bodyOffsetDeltaPx, paintedDelta.bodyOffsetDeltaPx)
          sample.metaHeightDeltaPx = Math.max(sample.metaHeightDeltaPx, paintedDelta.metaHeightDeltaPx)
          sample.rowHeightDeltaPx = Math.max(sample.rowHeightDeltaPx, paintedDelta.rowHeightDeltaPx)
          sample.maxDeltaPx = Math.max(sample.maxDeltaPx, paintedDelta.maxDeltaPx)
          state.lastNameUpdatePaintedMs = performance.now()
        })
      } else if (prev.isPlaceholder && isPlaceholder) {
        const measured = measureRowGeometry(row)
        if (measured.ok) {
          trackedRows.set(row, {
            isPlaceholder: true,
            rowHeight: measured.rowHeight,
            metaHeight: measured.metaHeight,
            contentOffset: measured.contentOffset,
          })
        }
      }
    }
  }
  const baseObserverOptions: MutationObserverInit = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'inert', 'aria-busy', 'hidden', 'aria-hidden', 'style'],
  }
  const switchBackObserverOptions: MutationObserverInit = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'inert', 'aria-busy', 'hidden', 'aria-hidden', 'style', 'disabled'],
  }
  let observerExpandedForSwitchBack = false
  const domObserver = new MutationObserver(checkDom)
  domObserver.observe(document, baseObserverOptions)

  state.checkDom = checkDom
  state.beginPhase = (opts: BeginPhaseOptions): number => {
    phaseEpoch += 1
    pendingSwitchBackPaintRaf = false
    currentExpectedOrg = opts.expectedOrg
    currentExpectedChannel = opts.expectedChannel ?? null
    templateAnyChannel = Boolean(opts.templateAnyChannel)
    expectedUrlPrefix = opts.expectedUrlPrefix ?? null
    trackSkeleton = Boolean(opts.trackSkeleton)
    captureApiBodySizes = opts.captureApiBodySizes === true
    switchBackExpectedRowCount =
      typeof opts.switchBackExpectedRowCount === 'number' ? opts.switchBackExpectedRowCount : null
    const needsSwitchBackObserver = switchBackExpectedRowCount !== null
    if (needsSwitchBackObserver !== observerExpandedForSwitchBack) {
      domObserver.disconnect()
      domObserver.observe(document, needsSwitchBackObserver ? switchBackObserverOptions : baseObserverOptions)
      observerExpandedForSwitchBack = needsSwitchBackObserver
    }
    if (opts.snapshotPreviousRows !== false) {
      const prev = new Set<string>()
      for (const el of Array.from(document.querySelectorAll('[data-message-id]'))) {
        const id = el.getAttribute('data-message-id')
        if (id) prev.add(id)
      }
      ignoreMessageIds = prev
    } else {
      ignoreMessageIds = null
    }
    state.timelineVisibleMs = null
    state.timelinePaintedMs = null
    state.firstRowMs = null
    state.firstPlaceholderRowMs = null
    state.firstNamedRowMs = null
    state.skeletonSeen = false
    positioningSeen = false
    state.positioningReleasedMs = null
    state.wsSubscribeSentMs = null
    state.wsSubscribedMs = null
    state.phaseApiStartIndex = state.apiCalls.length
    state.phaseStartMs = performance.now()
    return state.phaseStartMs
  }
  if (typeof window.history !== 'undefined' && window.history) {
    for (const method of ['pushState', 'replaceState'] as const) {
      const orig = window.history[method]
      if (typeof orig === 'function') {
        window.history[method] = function (...args: Parameters<History['pushState']>) {
          const res = orig.apply(this, args)
          if (expectedUrlPrefix !== null) checkDom()
          return res
        }
      }
    }
  }
  document.addEventListener('DOMContentLoaded', checkDom)

  const counts = new Map<string, number>()
  const normalizePath = (rawUrl: string): string => {
    const u = new URL(rawUrl, window.location.origin)
    let p = u.pathname
    if (currentExpectedOrg) p = p.replaceAll(currentExpectedOrg, '{org}')
    if (expectedOrg && currentExpectedOrg !== expectedOrg) p = p.replaceAll(expectedOrg, '{prevOrg}')
    if (currentExpectedChannel) p = p.replaceAll(currentExpectedChannel, '{channel}')
    if (templateAnyChannel) {
      p = p.replace(/\/channels\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '/channels/{channel}')
    }
    return p
  }

  // Match the Startup read's count validation without sending the body to the runner.
  function validStartupCounts(value: unknown): boolean {
    if (!value || typeof value !== 'object') return true
    if (Array.isArray(value)) return value.every(validStartupCounts)
    const fields = value as Record<string, unknown>
    const valid = (key: string) => Number.isSafeInteger(fields[key]) && Number(fields[key]) >= 0
    if ('unread_count' in fields && !(valid('unread_count') && valid('mention_unread_count'))) return false
    if ('main_unread_count' in fields && !(valid('main_unread_count') && (fields.kind === 'dm' || valid('main_mention_unread_count')))) return false
    return Object.values(fields).every(validStartupCounts)
  }

  const origFetch = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const parsedUrl = new URL(rawUrl, window.location.origin)
    const path = normalizePath(rawUrl)
    if (!path.startsWith('/api/')) return origFetch(input, init)

    let readId: string | null = null
    try {
      const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined)
      if (headers !== undefined) readId = new Headers(headers).get('x-fukulow-read-id')
    } catch {
      readId = null
    }

    const start = performance.now()
    let latestPrior: RawApiCall | null = null
    for (const c of state.apiCalls) {
      if (c.end !== null && c.end <= start && (!latestPrior || c.end > (latestPrior.end ?? 0))) {
        latestPrior = c
      }
    }
    const baseKey = `${method} ${path}`
    const count = (counts.get(baseKey) ?? 0) + 1
    counts.set(baseKey, count)
    const label = count === 1 ? baseKey : `${baseKey} #${count}`
    let resolveDone = () => {}
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    const record: RawApiCall = {
      seq: state.apiCalls.length + 1,
      method,
      path,
      rawPathname: parsedUrl.pathname,
      search: parsedUrl.search,
      readId,
      label,
      start,
      headersEnd: start,
      end: null,
      status: 0,
      latestEndedBefore: latestPrior ? latestPrior.label : null,
      done,
    }
    if (captureApiBodySizes && parsedUrl.origin === window.location.origin) {
      const body = init?.body
      const hasBody = body != null || (input instanceof Request && input.body !== null)
      record.bodySizeInput = {
        url: parsedUrl.href,
        requestBody: typeof body === 'string' ? body : hasBody ? undefined : 0,
      }
    }
    state.apiCalls.push(record)
    let startup: StartupFetch | undefined
    let reportStartup = () => {}
    let stopReadAbortObservation: (() => void) | undefined
    const signal = startupEvidence || trackPrefetch ? init?.signal ?? (input instanceof Request ? input.signal : undefined) : undefined
    if (trackPrefetch && signal) {
      const markAbort = () => { record.abortedAt = performance.now() }
      if (signal.aborted) markAbort()
      else {
        signal.addEventListener('abort', markAbort, { once: true })
        void done.then(() => signal.removeEventListener('abort', markAbort))
      }
    }
    if (startupEvidence && method === 'GET' && /^\/api\/v1\/orgs\/[^/]+\/startup$/.test(parsedUrl.pathname)) {
      const observed: StartupFetch = {
        path: parsedUrl.pathname + parsedUrl.search, startMs: start, headersMs: null, status: null,
        bodyEndMs: null, bodyValid: null, signalAborted: false, signalAbortedAtMs: null, rejectedAtMs: null, rejectionPhase: null,
        signalAbortedOnRejection: null,
      }
      startup = observed
      const index = startupReadIndex++
      reportStartup = () => { void startupEvidence.__fpStartupRead?.(index, observed).catch(() => {}) }
      const markAbort = () => {
        observed.signalAborted = true
        observed.signalAbortedAtMs = performance.now()
        reportStartup()
      }
      if (signal?.aborted) markAbort()
      else {
        signal?.addEventListener('abort', markAbort, { once: true })
        reportStartup()
      }
    } else if (startupEvidence && signal && !signal.aborted) {
      const markAbort = () => {
        void startupEvidence.__fpStartupReadAbort?.({
          path: parsedUrl.pathname + parsedUrl.search, method, atMs: performance.now(),
        }).catch(() => {})
      }
      signal.addEventListener('abort', markAbort, { once: true })
      stopReadAbortObservation = () => signal.removeEventListener('abort', markAbort)
    }
    function markStartupRejection(phase: NonNullable<StartupFetch['rejectionPhase']>) {
      if (!startup) return
      startup.rejectedAtMs = performance.now()
      startup.rejectionPhase = phase
      startup.signalAbortedOnRejection = signal?.aborted ?? false
      reportStartup()
    }
    const accessRefresh = trackAccessRefresh && method === 'GET' && parsedUrl.origin === window.location.origin &&
      (parsedUrl.pathname === `/api/v1/orgs/${expectedOrg}/me` || parsedUrl.pathname === `/api/v1/orgs/${expectedOrg}/channels`)
    if (accessRefresh) pendingAccessRefreshes.add(record)
    try {
      // Park refresh GETs before they enter the TLS proxy. Both legs then use
      // the timed RTT, and unrelated HTTP or WebSocket streams can keep moving.
      if (accessRefresh && accessRefreshHold) await accessRefreshHold
      const response = await origFetch(input, init)
      record.headersEnd = performance.now()
      record.status = response.status
      if (startup) {
        startup.headersMs = record.headersEnd
        startup.status = response.status
        reportStartup()
      }
      const markEnd = () => {
        if (record.end === null) {
          stopReadAbortObservation?.()
          record.end = performance.now()
          resolveDone()
          if (response.status >= 500) pendingAccessRefreshes.delete(record)
          if (switchBackExpectedRowCount !== null && state.timelinePaintedMs === null) {
            queueMicrotask(checkDom)
          }
        }
      }
      const origJson = response.json.bind(response)
      response.json = async () => {
        try {
          const body = await origJson()
          if (trackAccessRefresh) record.bodyReadEnd = performance.now()
          if (startup) {
            startup.bodyEndMs = performance.now()
            startup.bodyValid = Array.isArray(body?.channel_list?.channels) && validStartupCounts(body) &&
              (!body.timeline || (Array.isArray(body.timeline.page?.items) && Array.isArray(body.timeline.authors?.identities) &&
                body.timeline.page.history_generation === body.channel_list.history_generation))
            reportStartup()
          }
          return body
        } catch (error) {
          markStartupRejection('after-headers')
          throw error
        } finally {
          markEnd()
          pendingAccessRefreshes.delete(record)
        }
      }
      const origText = response.text.bind(response)
      response.text = async () => {
        try {
          return await origText()
        } finally {
          markEnd()
          pendingAccessRefreshes.delete(record)
        }
      }
      void response
        .clone()
        .arrayBuffer()
        .then(markEnd, markEnd)
      return response
    } catch (err) {
      markStartupRejection('before-headers')
      stopReadAbortObservation?.()
      record.end = performance.now()
      resolveDone()
      pendingAccessRefreshes.delete(record)
      if (switchBackExpectedRowCount !== null && state.timelinePaintedMs === null) {
        queueMicrotask(checkDom)
      }
      throw err
    }
  }

  const OrigWebSocket = window.WebSocket
  class TimedWebSocket extends OrigWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      if (state.wsConnectStartMs === null) state.wsConnectStartMs = performance.now()
      super(url, protocols)
      this.addEventListener('open', () => {
        if (state.wsOpenMs === null) state.wsOpenMs = performance.now()
      })
      this.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string' && (trackAccessRefresh || state.wsSubscribedMs === null)) {
          try {
            const parsed = JSON.parse(ev.data) as { type?: string; channel_id?: string }
            if (trackAccessRefresh && (parsed.type === 'activity_ready' || parsed.type === 'activity_reset' ||
                parsed.type === 'members_changed')) state.lastRoleInvalidationMs = performance.now()
            if (
              state.wsSubscribedMs === null && parsed.type === 'subscribed' &&
              (currentExpectedChannel === null || parsed.channel_id === currentExpectedChannel)
            ) {
              state.wsSubscribedMs = performance.now()
              void startupEvidence?.__fpStartupSubscribed?.(state.wsSubscribedMs).catch(() => {})
            }
          } catch {
            // ignore non-JSON
          }
        }
      })
    }
    override send(data: string | Blob | BufferSource) {
      if (typeof data === 'string' && state.wsSubscribeSentMs === null && data.includes('"subscribe"')) {
        state.wsSubscribeSentMs = performance.now()
      }
      super.send(data)
    }
  }
  window.WebSocket = TimedWebSocket
}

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

const overridePath = join(outDir, 'compose.override.yml')
const dockerConfigDir = join(outDir, 'docker-config')
const prebuiltImage = process.env.FIRST_PAINT_IMAGE?.trim()
const image = prebuiltImage || `${project}-app`
let env: NodeJS.ProcessEnv = { ...process.env }
const composeFlags: string[] = external ? JSON.parse(process.env.FIRST_PAINT_COMPOSE!) : ['compose', '--env-file', '/dev/null', '-p', project, '-f', 'compose.yml', '-f', 'compose.dev.yml', '-f', overridePath, '--profile', 'caddy']

function docker(args: string[], input?: string): string {
  return execFileSync('docker', args, {
    cwd: root,
    env,
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 600_000,
  }).trim()
}

function dc(args: string[], input?: string): string {
  return docker([...composeFlags, ...args], input)
}

async function getServerSpkiHashes(port: number): Promise<string[]> {
  return await new Promise<string[]>((resolvePromise, rejectPromise) => {
    const socket = tlsConnect(
      { host: '127.0.0.1', port, servername: targetDomain, rejectUnauthorized: false },
      () => {
        const hashes = new Set<string>()
        let cert: DetailedPeerCertificate | undefined = socket.getPeerCertificate(true)
        while (cert && cert.raw) {
          const x509 = new X509Certificate(cert.raw)
          const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' })
          hashes.add(createHash('sha256').update(spkiDer).digest('base64'))
          if (!cert.issuerCertificate || cert.issuerCertificate === cert) break
          cert = cert.issuerCertificate
        }
        socket.end()
        resolvePromise([...hashes])
      },
    )
    socket.on('error', rejectPromise)
  })
}

async function configurePageNetwork(
  context: import('@playwright/test').BrowserContext,
  page: import('@playwright/test').Page,
  cache: 'cold' | 'warm',
  network: NetworkProfile,
) {
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })
  if (cache === 'cold') await cdp.send('Network.clearBrowserCache')
  if (network.cdp !== null) await cdp.send('Network.emulateNetworkConditions', network.cdp)
  return cdp
}

async function measurePageLoad(
  context: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>['newContext']>>,
  baseUrl: string,
  targetPath: string,
  cache: 'cold' | 'warm',
  network: NetworkProfile,
  runNumber: number,
  expectedChannel = hotChannelId,
  startupWarmup = false,
): Promise<RunMetrics> {
  const page = await context.newPage()
  try {
    await page.addInitScript(installFirstPaintProbe, { expectedOrg: orgId, expectedChannel })

    await configurePageNetwork(context, page, cache, network)

    await page.goto(`${baseUrl}${targetPath}`, { waitUntil: 'commit', timeout: startupWarmup ? 20_000 : 60_000 })
    return await collectRunMetrics(page, {
      runNumber,
      expectedOrg: orgId,
      expectedChannel,
      ...(startupWarmup ? { primaryTimeoutMs: 20_000, diagnosticTimeoutMs: 1 } : {}),
    })
  } finally {
    await page.close()
  }
}

export async function runFirstPaintPilot(pilot: PaintPilot): Promise<void> {
  if (external || !prebuiltImage || pilot.out !== outDir) throw new Error('Pilot requires its prebuilt local stack')
  await main(pilot)
}

async function main(pilot?: PaintPilot): Promise<void> {
  const placement = pilot ? await import('./wasm-cap-pilot/placement.ts') : undefined
  const startupCapture = startupCaptureConfig(process.env)
  const scenario = startupCapture ? 'load' : parseScenario(process.env.FIRST_PAINT_SCENARIO)
  const firstVisitPrefetch = prefetchCell(process.env)
  if (firstVisitPrefetch && scenario !== 'channel-first-visit') {
    throw new Error('FIRST_PAINT_PREFETCH requires channel-first-visit')
  }
  const accessSwitchBack = isAccessSwitchBackScenario(scenario) ? scenario : null
  const revoked = accessSwitchBack === 'switch-back-revoked'
  const requireAuthorLookup = parseRequireAuthorLookup(process.env.FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP ??
    (firstVisitPrefetch ? String(PREFETCH_REQUIRE_AUTHOR_LOOKUP) : undefined))
  if (firstVisitPrefetch && requireAuthorLookup !== PREFETCH_REQUIRE_AUTHOR_LOOKUP) {
    throw new Error(`FIRST_PAINT_PREFETCH requires FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP=${PREFETCH_REQUIRE_AUTHOR_LOOKUP}`)
  }
  mkdirSync(outDir, { recursive: true })
  if (
    !process.env.DOCKER_CONFIG &&
    !existsSync(join(process.env.HOME ?? '', '.docker/cli-plugins')) &&
    existsSync('/Applications/Docker.app/Contents/Resources/cli-plugins')
  ) {
    mkdirSync(dockerConfigDir, { recursive: true })
    writeFileSync(
      join(dockerConfigDir, 'config.json'),
      JSON.stringify({ cliPluginsExtraDirs: ['/Applications/Docker.app/Contents/Resources/cli-plugins'] }),
    )
  }
  env = {
    ...process.env,
    ...(existsSync(dockerConfigDir) ? { DOCKER_CONFIG: dockerConfigDir } : {}),
    COMPOSE_PROJECT_NAME: project,
    FUKULOW_VERSION: '0.0.0-dev', // compose.dev.yml and the override replace the release image
    POSTGRES_PASSWORD: `fp345-db-only-${randomUUID()}`,
    POSTGRES_APP_PASSWORD: `fp345-app-only-${randomUUID()}`,
    FUKULOW_SETUP_TOKEN: external ? process.env.FUKULOW_SETUP_TOKEN : `fp345-setup-only-${randomUUID()}`,
    FUKULOW_COOKIE_SECURE: 'true',
    FUKULOW_DOMAIN: 'localhost',
    FUKULOW_EDGE_PREFIX: `10.${randomInt(192, 256)}.${randomInt(256)}`,
  }
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const sourceSha = resolveArmSourceSha({
    prebuiltImage,
    explicitSourceSha: process.env.FIRST_PAINT_SOURCE_SHA,
    inspectImageRevision: () => {
      try {
        return docker(['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', image]) || null
      } catch {
        return null
      }
    },
    checkoutSha: commitSha,
  })
  const networkProfiles = parseNetworkProfiles(process.env.FIRST_PAINT_RTT_MS)
  if (firstVisitPrefetch?.intentControl === 'slow-to-fast' && networkProfiles.some(net => net.rttMs !== 0)) {
    throw new Error('Slow-to-fast records the selection on the 0 ms profile')
  }
  if (firstVisitPrefetch?.intentControl === 'fast-to-slow' &&
    networkProfiles.some(net => net.rttMs !== 80 && net.rttMs !== 250)) {
    throw new Error('Fast-to-slow records the selection on the 80 or 250 ms profiles')
  }
  if (accessSwitchBack) validateAccessSwitchBackConfig(accessSwitchBack, sourceSha, networkProfiles)
  if (!external) writeFileSync(
    overridePath,
    placement ? placement.placedComposeOverride() : `services:
  app:
    image: ${image}
  migrate:
    image: ${image}
  caddy:
    ports: !override
      - "127.0.0.1::443"
`,
  )

  const hostCommands = { external, compose: dc, docker }
  const idleBefore = firstVisitPrefetch && readPrefetchHostBoundary(hostCommands)
  let hostRun: Omit<RunHost, 'after'> | undefined
  try {
    const startMode = external ? 'Using disposable' : prebuiltImage ? `Starting prebuilt image ${image} in` : 'Building and starting'
    console.log(`${startMode} Compose stack (${project}, profile: ${profile})...`)
    if (!external) {
      if (!prebuiltImage) dc(['build', 'app'])
      dc(['up', '-d', '--no-build', ...(pilot ? ['--pull', 'never'] : []), '--wait', '--wait-timeout', '120'])
      placement?.recordComposePlacement(outDir, dc)
    }

    const portOutput = external ? process.env.FIRST_PAINT_PORT! : dc(['port', 'caddy', '443'])
    const port = portOutput.split(':').at(-1)!
    const baseUrl = `https://${targetDomain}:${port}`
    console.log(`${profile} HTTPS listening at ${baseUrl}`)

    const apiContext = await pwRequest.newContext({ baseURL: external ? process.env.FIRST_PAINT_API : baseUrl, ignoreHTTPSErrors: true })
    let ownerContext: typeof apiContext | undefined
    try {
      for (let i = 0; i < 30; i++) {
        try {
          const res = await apiContext.get('/api/v1/health')
          if (res.ok() && (await res.text()) === 'ok') break
        } catch {
          // retry
        }
        if (i === 29) throw new Error('HTTPS health check did not succeed')
        await delay(1000)
      }

      // Obtain a server-generated Argon2 password hash via /api/v1/setup (same pattern as load/signin.ts),
      // then run load/hot-plans/seed.sql and copy the hash to m2@a.invalid.
      const setupRes = await apiContext.post('/api/v1/setup', {
        data: {
          organization_name: 'Bootstrap Seed',
          name: 'Bootstrap Owner',
          email: 'seed@example.invalid',
          password: memberPassword,
          setup_token: env.FUKULOW_SETUP_TOKEN,
        },
      })
      if (setupRes.status() !== 201) {
        throw new Error(`Initial setup failed with status ${setupRes.status()}`)
      }

      console.log('Seeding database with load/hot-plans/seed.sql (#325 dataset scale)...')
      const seedSql = readFileSync(join(root, 'load/hot-plans/seed.sql'), 'utf8')
      dc(['exec', '-T', 'db', 'psql', '-U', 'fukulow', '-d', 'fukulow', '-v', 'ON_ERROR_STOP=1'], seedSql)
      const channelFirstVisitSetup = applyChannelFirstVisitSetup(scenario, (sql) => {
        dc(['exec', '-T', 'db', 'psql', '-U', 'fukulow', '-d', 'fukulow', '-v', 'ON_ERROR_STOP=1'], sql)
      })
      dc([
        'exec',
        '-T',
        'db',
        'psql',
        '-U',
        'fukulow',
        '-d',
        'fukulow',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `UPDATE accounts SET password_hash = (SELECT password_hash FROM accounts WHERE email = 'seed@example.invalid')
         WHERE email IN ('${memberEmail}'${revoked ? `, '${SEED_OWNER_EMAIL}'` : ''});`,
      ])

      if (scenario === 'org-switch') {
        console.log('Adding measured Account as Org B Member for org-switch scenario (#1184)...')
        dc([
          'exec',
          '-T',
          'db',
          'psql',
          '-U',
          'fukulow',
          '-d',
          'fukulow',
          '-v',
          'ON_ERROR_STOP=1',
          '-c',
          ORG_B_MEMBER_SETUP_SQL,
        ])
      }

      const signInRes = await apiContext.post('/api/v1/session', {
        data: { email: memberEmail, password: memberPassword },
      })
      if (signInRes.status() !== 200) {
        throw new Error(`Sign-in as ${memberEmail} failed with status ${signInRes.status()}`)
      }
      if (scenario === 'channel-first-visit') await verifyChannelFirstVisitSetup(apiContext)
      if (revoked) {
        ownerContext = await pwRequest.newContext({ baseURL: external ? process.env.FIRST_PAINT_API : baseUrl, ignoreHTTPSErrors: true })
        const ownerSignIn = await ownerContext.post('/api/v1/session', {
          data: { email: SEED_OWNER_EMAIL, password: memberPassword },
        })
        if (ownerSignIn.status() !== 200) throw new Error(`Seed Owner sign-in failed with status ${ownerSignIn.status()}`)
      }
      const storageState = await apiContext.storageState()
      // Provisioning uses the private app port; only timed navigations traverse TLS.
      if (external) for (const cookie of storageState.cookies) { cookie.domain = targetDomain; cookie.secure = true }

      const pgVersion = dc(['exec', '-T', 'db', 'psql', '-U', 'fukulow', '-d', 'fukulow', '-Atc', 'SHOW server_version'])
      let imageDigest = process.env.FIRST_PAINT_IMAGE_DIGEST?.trim() || null
      if (!imageDigest && (!external || prebuiltImage)) {
        try {
          imageDigest = docker(['image', 'inspect', '--format', '{{if .RepoDigests}}{{index .RepoDigests 0}}{{else}}{{.Id}}{{end}}', image]) || null
        } catch {
          imageDigest = null
        }
      }
      const spkiHashes = startupCapture ? [] : await getServerSpkiHashes(Number(port))

      const switchBackReadiness =
        scenario === 'switch-back'
          ? await verifySwitchBackExpectedRowCount(apiContext, {
              orgId,
              channelId: hotChannelId,
              fixtureHeldRows: SWITCH_BACK_FIXTURE_HELD_ROWS,
              fixtureSource: SWITCH_BACK_FIXTURE_SOURCE,
            })
          : null

      // Trust Caddy's ephemeral SPKI at the CertVerifier layer so Chromium's HTTP disk cache
      // stores immutable static assets just like a production CA-signed deployment.
      const startupProxy = startupCapture ? await startStartupProxy(new URL(baseUrl), startupCapture.fault) : undefined
      const browser = await chromium.launch({
        headless: true,
        args: [`--ignore-certificate-errors-spki-list=${startupProxy?.spkiHash ?? spkiHashes.join(',')}`,
          ...(accessSwitchBack || startupProxy ? ['--disable-quic'] : []),
          ...(external ? [`--host-resolver-rules=MAP ${targetDomain} 127.0.0.1`] : [])],
      }).catch(async (error) => {
        await startupProxy?.close()
        throw error
      })
      try {
        const navigationOrigin = startupProxy?.origin ?? baseUrl
        const directChannelPath = `/o/${orgId}/c/${hotChannelId}`
        const paths: Array<{ label: '/' | '/o/:org/c/:channel'; path: string }> = [
          { label: '/', path: '/' },
          { label: '/o/:org/c/:channel', path: directChannelPath },
        ]
        const unthrottledProfile: NetworkProfile = { label: 'unthrottled', rttMs: null, cdp: null }
        const pilotPaint = pilot ? await import('./wasm-cap-pilot/paint.ts') : undefined
        const pilotArtifacts = pilot ? await import('./wasm-cap-pilot/artifacts.ts') : undefined
        const browserCdp = pilot && pilotPaint ? await pilotPaint.checkPilotBrowser(browser, pilot) : undefined

        const warmupMetrics: RunMetrics[] = []
        if (!accessSwitchBack) {
          console.log(`Running ${warmupRuns} warm-up navigations to stabilize PostgreSQL buffer/plan cache...`)
          const warmupCtx = await browser.newContext({ viewport, storageState })
          try {
            for (let w = 1; w <= warmupRuns; w++) {
              try {
                const start = pilotArtifacts?.stamp()
                const metrics = await measurePageLoad(warmupCtx, navigationOrigin, '/', 'warm', unthrottledProfile, w, hotChannelId, !!startupCapture)
                warmupMetrics.push(metrics)
                pilotArtifacts?.appendRecord(join(outDir, 'warmups.jsonl'), { start, end: pilotArtifacts.stamp(), metrics })
              } catch (error) {
                if (!startupCapture) throw error
                console.warn(`Unscored startup warm-up ${w}: ${String(error)}`)
              }
            }
          } finally {
            await warmupCtx.close()
          }
        }

        if (pilot && pilotPaint && browserCdp) {
          await pilotPaint.collectPilotPaint({
            pilot, origin: navigationOrigin, browserCdp,
            prepare: async (page, cache, network, markPilotTimeline) => {
              await page.addInitScript(installFirstPaintProbe, { expectedOrg: orgId, expectedChannel: hotChannelId, markPilotTimeline })
              await configurePageNetwork(page.context(), page, cache, network)
            },
            measure: (page, runNumber) => collectRunMetrics(page, { runNumber, expectedOrg: orgId, expectedChannel: hotChannelId }),
          }, browser, { viewport, storageState }, paths, networkProfiles)
          placement?.recordComposePlacement(outDir, dc)
          return
        }

        const reportEnvelope = {
          proxy: profile,
          baseUrl,
          measuredAt: new Date().toISOString(),
          commit: commitSha,
          sourceSha,
          image,
          imageDigest,
          host: {
            platform: platform(),
            release: release(),
            arch: arch(),
            cpuModel: cpus()[0]?.model ?? 'unknown',
            cpus: cpus().length,
            memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
            nodeVersion: process.version,
          },
          postgresVersion: pgVersion,
          dataset: buildScenarioDataset(scenario, {
            source: 'load/hot-plans/seed.sql',
            organizationId: orgId,
            memberEmail,
            visibleChannels: channelFirstVisitSetup ? 51 : 50,
            publicChannels: channelFirstVisitSetup ? 41 : 40,
            privateChannels: 10,
            openedChannelId: revoked ? PRIVATE_CHANNEL_ID : hotChannelId,
            openedChannelName: revoked ? 'channel-41' : 'channel-1',
            openedChannelMessages: revoked ? 2_000 : 100_000,
            openedChannelTopics: revoked ? 0 : 2_000,
            ...(channelFirstVisitSetup
              ? { otherSeedChannelsMessagesEach: 2_000, firstVisitChannelMessages: 200 }
              : { otherChannelsMessagesEach: 2_000 }),
            membersInOrgA: channelFirstVisitSetup ? 10_020 : 10_000,
          }, revoked ? PRIVATE_CHANNEL_ID : hotChannelId),
          ...(channelFirstVisitSetup ? { channelFirstVisitSetup } : {}),
          ...(accessSwitchBack ? {} : { cdpThrottleProfile }),
          ...(process.env.FIRST_PAINT_RTT_MS?.trim()
            ? { rttProfilesMs: networkProfiles.map((n) => n.rttMs) }
            : {}),
          viewport,
          runsPerCell,
          warmupRuns,
        }

        const resultsPath = join(outDir, 'results.json')
        if (startupCapture && startupProxy) {
          const results = await collectStartupFaultCells({
            config: startupCapture, paths, profiles: networkProfiles, browser,
            contextOptions: { viewport, storageState }, proxy: startupProxy, output: outDir, runsPerCell,
            prime: (context, path, network) => primeStartupCache(context, `${navigationOrigin}${path}`,
              (page) => configurePageNetwork(context, page, 'cold', network)),
            preparePage: async (page, network) => {
              await page.addInitScript(installFirstPaintProbe, {
                expectedOrg: orgId, expectedChannel: hotChannelId, notifyStartupTimeline: true,
              })
              return configurePageNetwork(page.context(), page, 'warm', network)
            },
          })
          writeFileSync(resultsPath, JSON.stringify({ ...reportEnvelope, baseUrl: navigationOrigin, ...results }, null, 2))
          console.log(`Saved full measurement results to ${resultsPath}`)
          return
        }

        if (accessSwitchBack) {
          const results = await collectAccessSwitchBackCells({
            scenario: accessSwitchBack, sourceSha, apiContext, ownerContext, browser,
            upstreamUrl: baseUrl, storageState, viewport, networkProfiles, runsPerCell, warmupRuns,
            installProbe: installFirstPaintProbe,
            warmup: async (proxyUrl, path) => {
              const context = await browser.newContext({ viewport, storageState })
              try {
                for (let w = 1; w <= warmupRuns; w++) {
                  const warmPath = w % 2 === 1 ? path : `/o/${orgId}/c/${SWITCH_BACK_CHANNEL_2_ID}`
                  const channelId = warmPath.split('/').at(-1)!
                  await measurePageLoad(context, proxyUrl, warmPath, 'warm', unthrottledProfile, w, channelId)
                }
              } finally {
                await context.close()
              }
            },
          })
          writeFileSync(resultsPath, JSON.stringify({ ...reportEnvelope, scenario, ...results }, null, 2))
          console.log(`Saved full measurement results to ${resultsPath}`)
          return
        }

        if (scenario === 'load') {
          const rawCells: Record<string, RunMetrics[]> = {}
          const summaries: CellSummary[] = []

          for (const net of networkProfiles) {
            for (const p of paths) {
              const coldRuns: RunMetrics[] = []
              const warmRuns: RunMetrics[] = []
              console.log(`Measuring path=${p.label} network=${net.label} (${runsPerCell} cold + ${runsPerCell} warm runs)...`)

              for (let i = 1; i <= runsPerCell; i++) {
                const context = await browser.newContext({
                  viewport,
                  storageState,
                })
                try {
                  const cold = await measurePageLoad(context, baseUrl, p.path, 'cold', net, i)
                  coldRuns.push(cold)
                  const warm = await measurePageLoad(context, baseUrl, p.path, 'warm', net, i)
                  warmRuns.push(warm)
                } finally {
                  await context.close()
                }
              }

              const coldKey = `${p.label}|${net.label}|cold`
              const warmKey = `${p.label}|${net.label}|warm`
              rawCells[coldKey] = coldRuns
              rawCells[warmKey] = warmRuns
              summaries.push(summarizeCell(p.label, p.path, net.label, 'cold', coldRuns))
              summaries.push(summarizeCell(p.label, p.path, net.label, 'warm', warmRuns))
            }
          }

          const report = buildLoadReport(reportEnvelope, warmupMetrics, summaries, rawCells)
          const { channelReads } = report
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
          if (channelReads.status === 'invalid') {
            console.warn(`Target 1 channelReads status: invalid (${channelReads.invalidCells.length} invalid cell(s))`)
          }
        } else if (scenario === 'org-switch') {
          const rawCells: Record<string, OrgSwitchRunMetrics[]> = {}
          const summaries: OrgSwitchCellSummary[] = []

          for (const net of networkProfiles) {
            console.log(
              `Measuring scenario=org-switch network=${net.label} (${SCENARIO_WARMUP_RUNS} warm-up + ${runsPerCell} recorded runs)...`,
            )
            for (let w = 1; w <= SCENARIO_WARMUP_RUNS; w++) {
              await measureOrgSwitchRun({
                browser,
                viewport,
                storageState,
                baseUrl,
                network: net,
                runNumber: -w,
                installProbe: installFirstPaintProbe,
              })
            }
            const runs: OrgSwitchRunMetrics[] = []
            for (let i = 1; i <= runsPerCell; i++) {
              runs.push(
                await measureOrgSwitchRun({
                  browser,
                  viewport,
                  storageState,
                  baseUrl,
                  network: net,
                  runNumber: i,
                  installProbe: installFirstPaintProbe,
                }),
              )
            }
            const cellKey = `org-switch|${net.label}|warm`
            rawCells[cellKey] = runs
            summaries.push(summarizeOrgSwitchCell(net, runs))
          }

          const report = {
            ...reportEnvelope,
            scenario,
            scenarioWarmupRunsPerProfile: SCENARIO_WARMUP_RUNS,
            summaries,
            rawCells,
          }
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
        } else if (scenario === 'switch-back') {
          if (!switchBackReadiness) {
            throw new Error('Setup failure: missing pre-warmup switchBackReadiness')
          }
          const rawCells: Record<string, SwitchBackRunMetrics[]> = {}
          const summaries: SwitchBackCellSummary[] = []

          for (const net of networkProfiles) {
            console.log(
              `Measuring scenario=switch-back network=${net.label} (${SCENARIO_WARMUP_RUNS} warm-up + ${runsPerCell} recorded runs, expectedRowCount=${switchBackReadiness.expectedRowCount})...`,
            )
            for (let w = 1; w <= SCENARIO_WARMUP_RUNS; w++) {
              await measureSwitchBackRun({
                browser,
                viewport,
                storageState,
                baseUrl,
                network: net,
                runNumber: -w,
                expectedRowCount: switchBackReadiness.expectedRowCount,
                installProbe: installFirstPaintProbe,
              })
            }
            const runs: SwitchBackRunMetrics[] = []
            for (let i = 1; i <= runsPerCell; i++) {
              runs.push(
                await measureSwitchBackRun({
                  browser,
                  viewport,
                  storageState,
                  baseUrl,
                  network: net,
                  runNumber: i,
                  expectedRowCount: switchBackReadiness.expectedRowCount,
                  installProbe: installFirstPaintProbe,
                }),
              )
            }
            const cellKey = `switch-back|${net.label}|warm`
            rawCells[cellKey] = runs
            summaries.push(summarizeSwitchBackCell(net, runs))
          }

          const report = {
            ...reportEnvelope,
            scenario,
            scenarioWarmupRunsPerProfile: SCENARIO_WARMUP_RUNS,
            switchBackReadiness,
            summaries,
            rawCells,
          }
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
        } else {
          const cell = firstVisitPrefetch
          const browserObservation = cell && await readPrefetchBrowser(browser)
          const placementBefore = browserObservation && readPrefetchPlacement(hostCommands, browserObservation.pid)
          const scenarioWarmups = cell ? warmupRuns : SCENARIO_WARMUP_RUNS
          const rawCells: Record<string, ChannelFirstVisitRunMetrics[]> = {}
          const summaries: ChannelFirstVisitCellSummary[] = []
          const markdown: string[] = []

          for (const net of networkProfiles) {
            console.log(
              `Measuring scenario=channel-first-visit network=${net.label} (${scenarioWarmups} warm-up + ${runsPerCell} recorded runs, requireAuthorLookup=${requireAuthorLookup})...`,
            )
            for (let w = 1; w <= scenarioWarmups; w++) {
              await measureChannelFirstVisitRun({
                browser,
                viewport,
                storageState,
                baseUrl,
                network: net,
                runNumber: -w,
                requireAuthorLookup,
                installProbe: installFirstPaintProbe, cell,
              })
            }
            const runs: ChannelFirstVisitRunMetrics[] = []
            for (let i = 1; i <= runsPerCell; i++) {
              runs.push(
                await measureChannelFirstVisitRun({
                  browser,
                  viewport,
                  storageState,
                  baseUrl,
                  network: net,
                  runNumber: i,
                  requireAuthorLookup,
                  installProbe: installFirstPaintProbe, cell,
                }),
              )
            }
            const cellKey = `channel-first-visit|${net.label}|warm`
            rawCells[cellKey] = runs
            const summary = summarizeChannelFirstVisitCell(net, runs)
            summaries.push(summary)
            const table = formatFirstVisitBodyBytesMarkdown(cellKey, summary.apiBodyBytes)
            markdown.push(table)
            console.log(table)
          }

          const report = {
            ...reportEnvelope,
            scenario,
            ...(cell ? { arm: cell.arm } : {}),
            scenarioWarmupRunsPerProfile: scenarioWarmups,
            scenarioOptions: {
              requireAuthorLookup,
              ...(cell ?? {}),
            },
            summaries,
            rawCells,
          }
          writeFileSync(resultsPath, JSON.stringify(report, null, 2))
          if (cell && browserObservation && placementBefore && idleBefore) {
            hostRun = {
              version: 1,
              run: { measuredAt: report.measuredAt, commit: commitSha, sourceSha, imageDigest, arm: cell.arm },
              browser: browserObservation.build,
              before: idleBefore,
              placement: { before: placementBefore, after: readPrefetchPlacement(hostCommands, browserObservation.pid) },
            }
          }
          writeFileSync(join(outDir, 'summary.md'), `${markdown.join('\n\n')}\n`)
        }
        console.log(`Saved full measurement results to ${resultsPath}`)
      } finally {
        await browser.close().finally(() => startupProxy?.close())
      }
    } finally {
      await ownerContext?.dispose()
      await apiContext.dispose()
    }
  } finally {
    console.log(`Tearing down Compose stack (${project})...`)
    try {
      if (!external) dc(['down', '-v', '--remove-orphans'])
    } catch (err) {
      console.error('Failed to tear down compose stack:', err)
      if (pilot) throw err
      process.exitCode = 1
    }
    try {
      // A prebuilt image (FIRST_PAINT_IMAGE) is reused across interleaved rounds, so it is never removed here.
      if (!external && !prebuiltImage) docker(['image', 'rm', '-f', image])
    } catch {
      // ignore
    }
    rmSync(overridePath, { force: true })
    if (hostRun) {
      const record: RunHost = { ...hostRun, after: readPrefetchHostBoundary(hostCommands) }
      writeFileSync(join(outDir, prefetchHostFilename), JSON.stringify(record, null, 2) + '\n')
    }
    rmSync(dockerConfigDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  await main()
}
