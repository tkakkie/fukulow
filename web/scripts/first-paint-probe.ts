import type { StartupFetch } from './first-paint-startup-path.ts'
import type { StartupReadAbort } from './first-paint-startup-requests.ts'

export type RelabelGeometrySample = {
  bodyOffsetDeltaPx: number
  metaHeightDeltaPx: number
  rowHeightDeltaPx: number
  maxDeltaPx: number
}

// Playwright serializes the probe, so its runtime dependencies must live inside the function.
export function installFirstPaintProbe({
  expectedOrg,
  expectedChannel,
  trackAccessRefresh = false,
  notifyStartupTimeline = false,
  markPilotTimeline = false,
}: {
  expectedOrg: string
  expectedChannel: string
  trackAccessRefresh?: boolean
  notifyStartupTimeline?: boolean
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
    let timelineRequestId: string | null = null
    try {
      const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined)
      if (headers !== undefined) {
        const fields = new Headers(headers)
        readId = fields.get('x-fukulow-read-id')
        timelineRequestId = fields.get('x-fukulow-timeline-read-id')
      }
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
    const signal = startupEvidence ? init?.signal ?? (input instanceof Request ? input.signal : undefined) : undefined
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
          ...(timelineRequestId === null ? {} : { requestId: timelineRequestId }),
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
        if (typeof ev.data === 'string' && (notifyStartupTimeline || trackAccessRefresh || state.wsSubscribedMs === null)) {
          try {
            const parsed = JSON.parse(ev.data) as { type?: string; channel_id?: string }
            if (notifyStartupTimeline && parsed.type === 'activity_ready') performance.mark('first-paint:activity-ready')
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
