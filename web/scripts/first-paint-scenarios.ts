// Playwright/CDP runners and in-page extraction for first-paint perceived-speed scenarios (#1184, #1183, #1181).
import { setTimeout as delay } from 'node:timers/promises'
import type { PrefetchCell } from '../../load/first-paint-prefetch-config.ts'
import { firstVisitIntentInPage, installPrefetchEvidence, readPrefetchEvidenceInPage } from '../../load/first-paint-prefetch.ts'
import { recordPrefetchNetwork } from './first-paint-prefetch-network.ts'
import type { APIRequestContext, Browser, CDPSession, Page } from '@playwright/test'
import {
  CHANNEL_FIRST_VISIT_ID,
  HOT_CHANNEL_ID,
  ORG_A_ID,
  ORG_B_ID,
  SCENARIO_SETTLE_MS,
  SCENARIO_TIMEOUT_MS,
  SWITCH_BACK_CHANNEL_2_ID,
  SWITCH_BACK_EXPECTED_ROWS_CAP,
  SWITCH_BACK_FIXTURE_HELD_ROWS,
  SWITCH_BACK_FIXTURE_SOURCE,
  SWITCH_BACK_TIMELINE_WINDOW_MS,
  classifyChannelFirstVisitRun,
  classifyOrgSwitchRun,
  classifySwitchBackRun,
  computeSwitchBackExpectedRowCount,
  isOrgBChannelPathname,
  resolveSwitchBackPostClickFailure,
  type ChannelFirstVisitRunMetrics,
  type OrgSwitchRunMetrics,
  type PhaseMetricsSnapshot,
  type ScenarioApiCall,
  type ScenarioNetworkProfile,
  type SwitchBackReadinessConfig,
  type SwitchBackRunMetrics,
} from './first-paint-scenarios-summary.ts'

export async function verifySwitchBackExpectedRowCount(
  apiContext: Pick<APIRequestContext, 'get'>,
  options: {
    orgId?: string
    channelId?: string
    fixtureHeldRows?: number
    fixtureSource?: string
  } = {},
): Promise<SwitchBackReadinessConfig> {
  const orgId = options.orgId ?? ORG_A_ID
  const channelId = options.channelId ?? HOT_CHANNEL_ID
  const fixtureHeldRows = options.fixtureHeldRows ?? SWITCH_BACK_FIXTURE_HELD_ROWS
  const source = options.fixtureSource ?? SWITCH_BACK_FIXTURE_SOURCE
  const expectedRowCount = computeSwitchBackExpectedRowCount(fixtureHeldRows)

  const res = await apiContext.get(`/api/v1/orgs/${orgId}/channels/${channelId}/timeline`)
  if (res.status() !== 200) {
    throw new Error(`Setup failure: pre-warmup switch-back timeline read failed with status ${res.status()}`)
  }
  const body = (await res.json()) as { items?: unknown }
  if (!Array.isArray(body?.items)) {
    throw new Error('Setup failure: pre-warmup switch-back timeline response missing items array')
  }
  const serverWindowRows = body.items.length
  const serverExpectedRowCount = computeSwitchBackExpectedRowCount(serverWindowRows)
  if (serverExpectedRowCount !== expectedRowCount) {
    throw new Error(
      `Setup failure: switch-back server timeline window disagrees with fixed fixture expectation (source=${source}, fixtureHeldRows=${fixtureHeldRows}, expectedRowCount=${expectedRowCount}, serverWindowRows=${serverWindowRows}, serverExpectedRowCount=${serverExpectedRowCount}). Both arms must match the fixed fixture row count.`,
    )
  }
  return {
    source,
    fixtureHeldRows,
    expectedRowCount,
    serverWindowRows,
    verifiedBeforeWarmup: true,
  }
}

export async function extractPhaseMetricsInPage(args: {
  settleTimeoutMs: number
  since?: number
}): Promise<PhaseMetricsSnapshot> {
  type RawPhaseApiCall = {
    method: string
    path: string
    start: number
    end: number | null
    status: number
    done: Promise<void>
    headersEnd: number
    bodySizeInput?: { url: string; requestBody?: string | number }
  }
  const s = (
    window as unknown as {
      __fp345: {
        phaseStartMs: number
        phaseApiStartIndex: number
        timelineVisibleMs: number | null
        timelinePaintedMs: number | null
        firstNamedRowMs: number | null
        firstRowMs: number | null
        skeletonSeen: boolean
        wsSubscribedMs: number | null
        apiCalls: RawPhaseApiCall[]
      }
    }
  ).__fp345

  const trackedCalls = args.since === undefined ? s.apiCalls.slice(s.phaseApiStartIndex)
    : s.apiCalls.filter(call => call.start >= args.since!)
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

  const origin = s.phaseStartMs
  const rel = (t: number | null): number | null => (t === null ? null : Number((t - origin).toFixed(2)))
  const apiCalls: ScenarioApiCall[] = trackedCalls.map((c) => {
    const end = c.end ?? performance.now()
    return {
      method: c.method,
      path: c.path,
      start: Number((c.start - origin).toFixed(2)),
      duration: Number((end - c.start).toFixed(2)),
      status: c.status,
    }
  })

  // Match browser entries after capturing timings. A missing entry must not
  // borrow the bytes of an earlier request or a retry to the same URL.
  const nextStartByUrl = new Map<string, number>()
  for (let i = trackedCalls.length - 1; i >= 0; i--) {
    const { bodySizeInput, start, headersEnd, status } = trackedCalls[i]
    if (!bodySizeInput) continue
    const { url, requestBody } = bodySizeInput
    const call = apiCalls[i]
    const nextStart = nextStartByUrl.get(url) ?? Infinity
    nextStartByUrl.set(url, start)
    if (typeof requestBody === 'string') call.requestBodyBytes = new TextEncoder().encode(requestBody).byteLength
    else if (requestBody !== undefined) call.requestBodyBytes = requestBody
    if (status === 0) continue
    const entries = (performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[])
      .filter((entry) => entry.initiatorType === 'fetch' &&
        entry.startTime >= start && entry.startTime < nextStart && entry.startTime <= headersEnd)
    if (entries.length === 1) {
      call.responseEncodedBodyBytes = entries[0].encodedBodySize
      call.responseDecodedBodyBytes = entries[0].decodedBodySize
    }
  }

  return {
    pathname: window.location.pathname,
    phaseStartMs: origin,
    timelineVisibleMs: rel(s.timelineVisibleMs),
    timelinePaintedMs: rel(s.timelinePaintedMs),
    firstNamedRowMs: rel(s.firstNamedRowMs),
    firstRowMs: rel(s.firstRowMs),
    skeletonSeen: Boolean(s.skeletonSeen),
    wsResubscribedMs: rel(s.wsSubscribedMs),
    apiCalls,
  }
}

async function applyRttProfile(cdp: CDPSession, network: ScenarioNetworkProfile): Promise<void> {
  if (network.cdp === null) return
  await cdp.send('Network.emulateNetworkConditions', {
    offline: network.cdp.offline,
    latency: network.cdp.latency,
    downloadThroughput: network.cdp.downloadThroughput,
    uploadThroughput: network.cdp.uploadThroughput,
  })
}

async function waitForStartTimeline(page: Page, timeoutMs: number): Promise<void> {
  await page.waitForFunction(
    () => {
      const s = (
        window as unknown as {
          __fp345?: { timelineVisibleMs: number | null; timelinePaintedMs: number | null }
        }
      ).__fp345
      return Boolean(s && s.timelineVisibleMs !== null && s.timelinePaintedMs !== null)
    },
    undefined,
    { timeout: timeoutMs },
  )
}

export async function measureOrgSwitchRun(options: {
  browser: Browser
  viewport: { width: number; height: number }
  storageState: NonNullable<Parameters<Browser['newContext']>[0]>['storageState']
  baseUrl: string
  network: ScenarioNetworkProfile
  runNumber: number
  installProbe: (args: { expectedOrg: string; expectedChannel: string }) => void
}): Promise<OrgSwitchRunMetrics> {
  const context = await options.browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
  })
  const page = await context.newPage()
  try {
    await page.addInitScript(options.installProbe, {
      expectedOrg: ORG_A_ID,
      expectedChannel: HOT_CHANNEL_ID,
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })

    // Load start route UNTHROTTLED and wait for timeline visible+painted plus settle.
    await page.goto(`${options.baseUrl}/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, {
      waitUntil: 'commit',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await waitForStartTimeline(page, SCENARIO_TIMEOUT_MS)
    await page.waitForSelector(`select.org-switcher__select option[value="${ORG_B_ID}"]`, {
      state: 'attached',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await delay(SCENARIO_SETTLE_MS)

    // Apply RTT profile only for the timed action.
    await applyRttProfile(cdp, options.network)

    const dispatched = await page.evaluate((targetOrgId) => {
      const select = document.querySelector<HTMLSelectElement>('select.org-switcher__select')
      if (!select) return { ok: false as const, reason: 'org_switcher_not_found' }
      const hasOption = Array.from(select.options).some((opt) => opt.value === targetOrgId)
      if (!hasOption) return { ok: false as const, reason: 'org_b_option_not_found' }
      const probe = (
        window as unknown as {
          __fp345?: {
            beginPhase?: (opts: {
              expectedOrg: string
              expectedChannel?: string | null
              templateAnyChannel?: boolean
              expectedUrlPrefix?: string | null
              trackSkeleton?: boolean
              snapshotPreviousRows?: boolean
            }) => number
          }
        }
      ).__fp345
      if (!probe?.beginPhase) return { ok: false as const, reason: 'probe_not_ready' }
      probe.beginPhase({
        expectedOrg: targetOrgId,
        expectedChannel: null,
        templateAnyChannel: true,
        expectedUrlPrefix: `/o/${targetOrgId}/c/`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      select.value = targetOrgId
      select.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true as const }
    }, ORG_B_ID)

    if (!dispatched.ok) {
      return classifyOrgSwitchRun({
        run: options.runNumber,
        targetChannelIsOrgB: false,
        timelineVisibleMs: null,
        timelinePaintedMs: null,
        firstNamedRowMs: null,
        apiCalls: [],
        failureReason: dispatched.reason,
      })
    }

    let failureReason: string | null = null
    try {
      await page.waitForFunction(
        (targetOrgPrefix) => {
          const s = (
            window as unknown as {
              __fp345?: {
                timelineVisibleMs: number | null
                timelinePaintedMs: number | null
                firstNamedRowMs: number | null
                checkDom?: () => void
              }
            }
          ).__fp345
          if (!s) return false
          s.checkDom?.()
          return (
            window.location.pathname.startsWith(targetOrgPrefix) &&
            s.timelineVisibleMs !== null &&
            s.timelinePaintedMs !== null &&
            s.firstNamedRowMs !== null
          )
        },
        `/o/${ORG_B_ID}/c/`,
        { timeout: SCENARIO_TIMEOUT_MS },
      )
    } catch {
      failureReason = 'timeout_30s'
    }

    const snapshot = await page.evaluate(extractPhaseMetricsInPage, {
      settleTimeoutMs: failureReason ? 500 : 2_000,
    })
    return classifyOrgSwitchRun({
      run: options.runNumber,
      targetChannelIsOrgB: isOrgBChannelPathname(snapshot.pathname),
      timelineVisibleMs: snapshot.timelineVisibleMs,
      timelinePaintedMs: snapshot.timelinePaintedMs,
      firstNamedRowMs: snapshot.firstNamedRowMs,
      apiCalls: snapshot.apiCalls,
      failureReason,
    })
  } catch {
    return classifyOrgSwitchRun({
      run: options.runNumber,
      targetChannelIsOrgB: false,
      timelineVisibleMs: null,
      timelinePaintedMs: null,
      firstNamedRowMs: null,
      apiCalls: [],
      failureReason: 'setup_or_navigation_error',
    })
  } finally {
    await page.close()
    await context.close()
  }
}

export async function measureSwitchBackRun(options: {
  browser: Browser
  viewport: { width: number; height: number }
  storageState: NonNullable<Parameters<Browser['newContext']>[0]>['storageState']
  baseUrl: string
  network: ScenarioNetworkProfile
  runNumber: number
  expectedRowCount?: number
  settleMs?: number
  installProbe: (args: { expectedOrg: string; expectedChannel: string }) => void
}): Promise<SwitchBackRunMetrics> {
  const expectedRowCount = options.expectedRowCount ?? SWITCH_BACK_EXPECTED_ROWS_CAP
  const settleMs = options.settleMs ?? SCENARIO_SETTLE_MS
  const context = await options.browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
  })
  const page = await context.newPage()
  try {
    await page.addInitScript(options.installProbe, {
      expectedOrg: ORG_A_ID,
      expectedChannel: HOT_CHANNEL_ID,
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })

    // Step 1: Load c1 UNTHROTTLED and wait for timeline visible+painted plus settle.
    await page.goto(`${options.baseUrl}/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, {
      waitUntil: 'commit',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await waitForStartTimeline(page, SCENARIO_TIMEOUT_MS)
    await page.waitForSelector(`li.channel-list__item[data-channel-id="${SWITCH_BACK_CHANNEL_2_ID}"] button.ui-list-row`, {
      state: 'attached',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    if (settleMs > 0) await delay(settleMs)

    // Step 2: Still UNTHROTTLED, switch to c2 and wait until c2's timeline is visible+painted + settle.
    const clickedC2 = await page.evaluate(
      ({ orgA, c2 }) => {
        const btn = document.querySelector<HTMLButtonElement>(
          `li.channel-list__item[data-channel-id="${c2}"] button.ui-list-row`,
        )
        if (!btn) return false
        const probe = (
          window as unknown as {
            __fp345?: {
              beginPhase?: (opts: {
                expectedOrg: string
                expectedChannel?: string | null
                templateAnyChannel?: boolean
                expectedUrlPrefix?: string | null
                trackSkeleton?: boolean
                snapshotPreviousRows?: boolean
              }) => number
            }
          }
        ).__fp345
        if (!probe?.beginPhase) return false
        probe.beginPhase({
          expectedOrg: orgA,
          expectedChannel: c2,
          templateAnyChannel: false,
          expectedUrlPrefix: `/o/${orgA}/c/${c2}`,
          trackSkeleton: false,
          snapshotPreviousRows: true,
        })
        btn.click()
        return true
      },
      { orgA: ORG_A_ID, c2: SWITCH_BACK_CHANNEL_2_ID },
    )
    if (!clickedC2) {
      return classifySwitchBackRun({
        run: options.runNumber,
        expectedRowCount,
        targetChannelMatched: false,
        firstRowMs: null,
        timelinePaintedMs: null,
        skeletonSeen: false,
        wsResubscribedMs: null,
        apiCalls: [],
        failureReason: 'c2_button_not_found',
      })
    }

    await page.waitForFunction(
      (expectedPath) => {
        const s = (
          window as unknown as {
            __fp345?: {
              firstRowMs: number | null
              timelinePaintedMs: number | null
              checkDom?: () => void
            }
          }
        ).__fp345
        if (!s) return false
        s.checkDom?.()
        return window.location.pathname === expectedPath && s.firstRowMs !== null && s.timelinePaintedMs !== null
      },
      `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
      { timeout: SCENARIO_TIMEOUT_MS },
    )
    if (settleMs > 0) await delay(settleMs)

    // Step 3: Apply RTT profile only for the timed switch-back to c1.
    await applyRttProfile(cdp, options.network)

    const clickedC1 = await page.evaluate(
      ({ orgA, c1, expectedRows }) => {
        const btn = document.querySelector<HTMLButtonElement>(
          `li.channel-list__item[data-channel-id="${c1}"] button.ui-list-row`,
        )
        if (!btn) return { ok: false as const, reason: 'c1_button_not_found' }
        const probe = (
          window as unknown as {
            __fp345?: {
              beginPhase?: (opts: {
                expectedOrg: string
                expectedChannel?: string | null
                templateAnyChannel?: boolean
                expectedUrlPrefix?: string | null
                trackSkeleton?: boolean
                snapshotPreviousRows?: boolean
                switchBackExpectedRowCount?: number | null
              }) => number
            }
          }
        ).__fp345
        if (!probe?.beginPhase) return { ok: false as const, reason: 'probe_not_ready' }
        probe.beginPhase({
          expectedOrg: orgA,
          expectedChannel: c1,
          templateAnyChannel: false,
          expectedUrlPrefix: `/o/${orgA}/c/${c1}`,
          trackSkeleton: true,
          snapshotPreviousRows: true,
          switchBackExpectedRowCount: expectedRows,
        })
        btn.click()
        return { ok: true as const }
      },
      { orgA: ORG_A_ID, c1: HOT_CHANNEL_ID, expectedRows: expectedRowCount },
    )

    if (!clickedC1.ok) {
      return classifySwitchBackRun({
        run: options.runNumber,
        expectedRowCount,
        targetChannelMatched: false,
        firstRowMs: null,
        timelinePaintedMs: null,
        skeletonSeen: false,
        wsResubscribedMs: null,
        apiCalls: [],
        failureReason: clickedC1.reason,
      })
    }

    const expectedC1Path = `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`
    let timedOut = false
    try {
      await page.waitForFunction(
        (expectedPath) => {
          const s = (
            window as unknown as {
              __fp345?: {
                firstRowMs: number | null
                timelinePaintedMs: number | null
                checkDom?: () => void
              }
            }
          ).__fp345
          if (!s) return false
          s.checkDom?.()
          return window.location.pathname === expectedPath && s.firstRowMs !== null && s.timelinePaintedMs !== null
        },
        expectedC1Path,
        { timeout: SCENARIO_TIMEOUT_MS },
      )
    } catch {
      timedOut = true
    }

    // Observe the full [switchStart, firstRow + 2,000 ms] window for /timeline GETs and WS resubscribe.
    if (!timedOut) {
      await page.evaluate(async (windowMs) => {
        const s = (window as unknown as { __fp345?: { firstRowMs: number | null } }).__fp345
        const firstRowAbs = s?.firstRowMs
        if (firstRowAbs === null || firstRowAbs === undefined) return
        const remaining = firstRowAbs + windowMs - performance.now()
        if (remaining > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, remaining))
        }
      }, SWITCH_BACK_TIMELINE_WINDOW_MS)
    }

    const snapshot = await page.evaluate(extractPhaseMetricsInPage, {
      settleTimeoutMs: 500,
    })
    const targetChannelMatched = snapshot.pathname === expectedC1Path
    const failureReason = resolveSwitchBackPostClickFailure({ timedOut })
    return classifySwitchBackRun({
      run: options.runNumber,
      expectedRowCount,
      targetChannelMatched,
      firstRowMs: snapshot.firstRowMs,
      timelinePaintedMs: snapshot.timelinePaintedMs,
      skeletonSeen: snapshot.skeletonSeen,
      wsResubscribedMs: snapshot.wsResubscribedMs,
      apiCalls: snapshot.apiCalls,
      failureReason,
    })
  } catch {
    return classifySwitchBackRun({
      run: options.runNumber,
      expectedRowCount,
      targetChannelMatched: false,
      firstRowMs: null,
      timelinePaintedMs: null,
      skeletonSeen: false,
      wsResubscribedMs: null,
      apiCalls: [],
      failureReason: 'setup_or_navigation_error',
    })
  } finally {
    await page.close()
    await context.close()
  }
}

export async function measureChannelFirstVisitRun(options: {
  browser: Browser
  viewport: { width: number; height: number }
  storageState: NonNullable<Parameters<Browser['newContext']>[0]>['storageState']
  baseUrl: string
  network: ScenarioNetworkProfile
  runNumber: number
  requireAuthorLookup?: boolean
  cell?: PrefetchCell
  installProbe: (args: { expectedOrg: string; expectedChannel: string; trackPrefetch?: boolean }) => void
}): Promise<ChannelFirstVisitRunMetrics> {
  const { cell } = options
  const classifyOptions = { requireAuthorLookup: options.requireAuthorLookup }
  const context = await options.browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
  })
  const page = await context.newPage()
  try {
    await page.addInitScript(options.installProbe, {
      expectedOrg: ORG_A_ID,
      expectedChannel: HOT_CHANNEL_ID,
      trackPrefetch: Boolean(cell),
    })
    if (cell) await page.addInitScript(installPrefetchEvidence)
    const cdp = await context.newCDPSession(page)
    const initialUrl = `${options.baseUrl}/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`
    const readNetwork = cell && recordPrefetchNetwork(cdp, initialUrl)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })

    if (cell?.intentControl === 'slow-to-fast') {
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 250, downloadThroughput: -1, uploadThroughput: -1 })
    } else if (cell && cell.intentControl !== 'fast-to-slow') await applyRttProfile(cdp, options.network)

    // Both prefetch arms settle the same starting view at the startup profile.
    await page.goto(initialUrl, {
      waitUntil: 'commit',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await waitForStartTimeline(page, SCENARIO_TIMEOUT_MS)
    const selector = `li.channel-list__item[data-channel-id="${CHANNEL_FIRST_VISIT_ID}"] .ui-list-row-group:not(.ui-list-row-group--topic) > button.ui-list-row`
    await page.waitForSelector(selector, {
      state: 'attached',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await delay(SCENARIO_SETTLE_MS)

    if (cell) {
      await page.waitForFunction(() => {
        const p = (window as unknown as { __fp345?: { wsSubscribedMs: number | null; apiCalls: { end: number | null }[] } }).__fp345
        return Boolean(p?.wsSubscribedMs != null && p.apiCalls.every(call => call.end !== null))
      }, undefined, { timeout: SCENARIO_TIMEOUT_MS })
    }
    if (cell?.intentControl === 'slow-to-fast') {
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    } else if (!cell || cell.intentControl === 'fast-to-slow') await applyRttProfile(cdp, options.network)

    const intent = cell && await page.evaluate(firstVisitIntentInPage, {
      cell, org: ORG_A_ID, channel: CHANNEL_FIRST_VISIT_ID, selector,
    })
    const withNetworkEvidence = async ({ pageCapture, ...evidence }: ReturnType<typeof readPrefetchEvidenceInPage>) => {
      // Drain pending Network events on this session before reconciling the capture window.
      if (!pageCapture || !readNetwork) return evidence
      try {
        await cdp.send('Runtime.evaluate', { expression: 'void 0' })
        return { ...evidence, capture: readNetwork(pageCapture) }
      } catch {
        return evidence
      }
    }
    if (cell && !intent) throw new Error('Target intent unavailable')
    if (intent?.cancelled) {
      await delay(2_000)
      const pageEvidence = await page.evaluate(readPrefetchEvidenceInPage, intent)
      const stayed = new URL(page.url()).pathname === intent.before
      const evidence = await withNetworkEvidence(pageEvidence)
      const result = classifyChannelFirstVisitRun({
        run: options.runNumber, targetChannelMatched: false, timelineVisibleMs: null,
        timelinePaintedMs: null, firstNamedRowMs: null, apiCalls: [],
      }, classifyOptions)
      return {
        ...result, valid: stayed, invalidReason: stayed ? null : 'cancel_navigated',
        cancelledFirstPageCalls: evidence.cancelledFirstPageCalls, prefetchEvidence: evidence,
      }
    }
    const clickedTarget = intent ? { ok: true as const } : await page.evaluate(
      ({ orgA, targetChannelId }) => {
        const btn = document.querySelector<HTMLButtonElement>(
          `li.channel-list__item[data-channel-id="${targetChannelId}"] button.ui-list-row`,
        )
        if (!btn) return { ok: false as const, reason: 'target_channel_button_not_found' }
        const probe = (
          window as unknown as {
            __fp345?: {
              beginPhase?: (opts: {
                expectedOrg: string
                expectedChannel?: string | null
                templateAnyChannel?: boolean
                expectedUrlPrefix?: string | null
                trackSkeleton?: boolean
                snapshotPreviousRows?: boolean
                captureApiBodySizes?: boolean
              }) => number
            }
          }
        ).__fp345
        if (!probe?.beginPhase) return { ok: false as const, reason: 'probe_not_ready' }
        probe.beginPhase({
          expectedOrg: orgA,
          expectedChannel: targetChannelId,
          templateAnyChannel: false,
          expectedUrlPrefix: `/o/${orgA}/c/${targetChannelId}`,
          trackSkeleton: false,
          snapshotPreviousRows: true,
          captureApiBodySizes: true,
        })
        btn.click()
        return { ok: true as const }
      },
      { orgA: ORG_A_ID, targetChannelId: CHANNEL_FIRST_VISIT_ID },
    )

    if (!clickedTarget.ok) {
      return classifyChannelFirstVisitRun(
        {
          run: options.runNumber,
          targetChannelMatched: false,
          timelineVisibleMs: null,
          timelinePaintedMs: null,
          firstNamedRowMs: null,
          apiCalls: [],
          failureReason: clickedTarget.reason,
        },
        classifyOptions,
      )
    }

    const expectedTargetPath = `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`
    let failureReason: string | null = null
    try {
      await page.waitForFunction(
        (expectedPath) => {
          const s = (
            window as unknown as {
              __fp345?: {
                timelineVisibleMs: number | null
                timelinePaintedMs: number | null
                firstNamedRowMs: number | null
                checkDom?: () => void
              }
            }
          ).__fp345
          if (!s) return false
          s.checkDom?.()
          return (
            window.location.pathname === expectedPath &&
            s.timelineVisibleMs !== null &&
            s.timelinePaintedMs !== null &&
            s.firstNamedRowMs !== null
          )
        },
        expectedTargetPath,
        { timeout: SCENARIO_TIMEOUT_MS },
      )
    } catch {
      failureReason = 'timeout_30s'
    }

    const snapshot = await page.evaluate(extractPhaseMetricsInPage, {
      settleTimeoutMs: failureReason ? 500 : 2_000,
      since: intent?.intentAt,
    })
    const evidence = intent && await withNetworkEvidence(await page.evaluate(readPrefetchEvidenceInPage, intent))
    return classifyChannelFirstVisitRun(
      {
        run: options.runNumber,
        targetChannelMatched: snapshot.pathname === expectedTargetPath,
        timelineVisibleMs: snapshot.timelineVisibleMs,
        timelinePaintedMs: snapshot.timelinePaintedMs,
        firstNamedRowMs: snapshot.firstNamedRowMs,
        apiCalls: snapshot.apiCalls,
        prefetchEvidence: evidence,
        failureReason,
      },
      classifyOptions,
    )
  } catch {
    return classifyChannelFirstVisitRun(
      {
        run: options.runNumber,
        targetChannelMatched: false,
        timelineVisibleMs: null,
        timelinePaintedMs: null,
        firstNamedRowMs: null,
        apiCalls: [],
        failureReason: 'setup_or_navigation_error',
      },
      classifyOptions,
    )
  } finally {
    await page.close()
    await context.close()
  }
}
