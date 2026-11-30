// Playwright/CDP runners and in-page extraction for first-paint perceived-speed scenarios (#1184, #1183, #1181).
import { setTimeout as delay } from 'node:timers/promises'
import type { APIRequestContext, Browser, CDPSession, Page } from '@playwright/test'
import { selectFirstVisitTargetInPage, type FirstPageOutcome, type IntentCancelMode } from './first-paint-intent.ts'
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
  type CancelledIntentRun,
  type ChannelFirstVisitRunMetrics,
  type FirstVisitScenario,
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
  firstPage?: { path: string; apiStartIndex: number }
  includePrefetchInApiCalls?: boolean
  intentCancel?: boolean
}): Promise<PhaseMetricsSnapshot> {
  type RawPhaseApiCall = {
    method: string
    path: string
    rawPathname: string
    search: string
    start: number
    end: number | null
    status: number
    outcome?: FirstPageOutcome
    inFlightAtCancel?: boolean
    done: Promise<void>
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

  const clickCalls = args.intentCancel ? [] : s.apiCalls.slice(s.phaseApiStartIndex)
  const firstPage = args.firstPage
  const firstPageCalls = firstPage && s.apiCalls.slice(firstPage.apiStartIndex).filter(call => {
    if (call.method !== 'GET' || call.rawPathname !== firstPage.path) return false
    const query = new URLSearchParams(call.search)
    return !['as_of_seq', 'before_position', 'after_position', 'before_seq'].some(key => query.has(key)) &&
      (!args.intentCancel || !query.has('after_seq'))
  })
  const clickCallSet = new Set(clickCalls)
  const preClickFirstPageCalls = firstPageCalls?.filter(call => !clickCallSet.has(call)) ?? []
  const settling = [...preClickFirstPageCalls, ...clickCalls]
  const trackedCalls = args.includePrefetchInApiCalls ? settling : clickCalls
  if (args.settleTimeoutMs > 0 && settling.some((c) => c.end === null)) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(settling.map((c) => c.done)),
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
      // The probe still templates the starting Channel when the intent GET begins.
      path: clickCallSet.has(c) ? c.path : c.path.replace(/\/channels\/[^/]+/, '/channels/{channel}'),
      start: Number((c.start - origin).toFixed(2)),
      duration: Number((end - c.start).toFixed(2)),
      status: c.status,
    }
  })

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
    ...(args.intentCancel ? { cancelledFirstPageCalls: firstPageCalls?.map(call => ({
      outcome: call.outcome ?? 'pending',
      inFlightAtCancel: call.inFlightAtCancel === true,
    })) } :
      firstPageCalls ? { firstPageCalls: firstPageCalls.map(call => ({
        beforeClick: call.start < origin,
        endMs: rel(call.end ?? performance.now())!,
        status: call.end === null ? 0 : call.status,
      })) } : {}),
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
  scenario?: FirstVisitScenario
  intentDelayMs?: number
  intentCancel?: IntentCancelMode
  installProbe: (args: { expectedOrg: string; expectedChannel: string; trackIntentOutcome?: boolean }) => void
}): Promise<ChannelFirstVisitRunMetrics | CancelledIntentRun> {
  const topic = options.scenario === 'topic-first-open'
  const intentDelayMs = options.intentDelayMs ?? 0
  const intentCancel = options.intentCancel
  const classifyOptions = { requireAuthorLookup: options.requireAuthorLookup, intentDelayMs }
  const failedRun = (invalidReason: string) => intentCancel
    ? { run: options.runNumber, valid: false, invalidReason, cancelledFirstPageCalls: null }
    : classifyChannelFirstVisitRun({
        run: options.runNumber,
        targetChannelMatched: false,
        timelineVisibleMs: null,
        timelinePaintedMs: null,
        firstNamedRowMs: null,
        apiCalls: [],
        failureReason: invalidReason,
      }, classifyOptions)
  const context = await options.browser.newContext({
    viewport: options.viewport,
    storageState: options.storageState,
  })
  const page = await context.newPage()
  try {
    await page.addInitScript(options.installProbe, {
      expectedOrg: ORG_A_ID,
      expectedChannel: HOT_CHANNEL_ID,
      ...(intentCancel ? { trackIntentOutcome: true } : {}),
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false })

    // Step 1: Load hot Channel UNTHROTTLED and wait for timeline visible+painted plus settle.
    await page.goto(`${options.baseUrl}/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, {
      waitUntil: 'commit',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await waitForStartTimeline(page, SCENARIO_TIMEOUT_MS)
    const buttonSelector = topic ? '#main-content button.ui-topic-summary[data-topic-id]'
      : `li.channel-list__item[data-channel-id="${CHANNEL_FIRST_VISIT_ID}"] button.ui-list-row`
    await page.waitForSelector(buttonSelector, {
      state: 'attached',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await delay(SCENARIO_SETTLE_MS)

    // Apply RTT after the initial Channel has settled.
    await applyRttProfile(cdp, options.network)

    const target = await page.evaluate(
      selectFirstVisitTargetInPage,
      {
        orgA: ORG_A_ID,
        targetChannelId: topic ? HOT_CHANNEL_ID : CHANNEL_FIRST_VISIT_ID,
        buttonSelector,
        topic,
        intentDelayMs,
        ...(intentCancel ? { intentCancel } : {}),
      },
    )

    if (!target.ok) return failedRun(target.reason)
    if (intentCancel) {
      const snapshot = await page.evaluate(extractPhaseMetricsInPage, {
        settleTimeoutMs: 2_000, firstPage: target.firstPage, intentCancel: true,
      })
      if (snapshot.pathname !== target.startingPath) return failedRun('cancel_navigated')
      if (!snapshot.cancelledFirstPageCalls) return failedRun('cancel_capture_missing')
      return {
        run: options.runNumber,
        valid: true,
        invalidReason: null,
        cancelledFirstPageCalls: snapshot.cancelledFirstPageCalls,
        ...(target.topicId === undefined ? {} : { targetTopicId: target.topicId }),
      }
    }

    const expectedTargetPath = target.pathname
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
      firstPage: target.firstPage,
      ...(intentDelayMs > 0 ? { includePrefetchInApiCalls: true } : {}),
    })
    return classifyChannelFirstVisitRun(
      {
        run: options.runNumber,
        targetChannelMatched: snapshot.pathname === expectedTargetPath,
        timelineVisibleMs: snapshot.timelineVisibleMs,
        timelinePaintedMs: snapshot.timelinePaintedMs,
        firstNamedRowMs: snapshot.firstNamedRowMs,
        apiCalls: snapshot.apiCalls,
        firstPageCalls: snapshot.firstPageCalls,
        targetTopicId: target.topicId,
        failureReason,
      },
      classifyOptions,
    )
  } catch {
    return failedRun('setup_or_navigation_error')
  } finally {
    await page.close()
    await context.close()
  }
}
