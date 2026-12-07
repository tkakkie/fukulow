import { setTimeout as delay } from 'node:timers/promises'
import type { APIRequestContext, Browser } from '@playwright/test'
import { applyRttProfile, waitForStartTimeline } from './first-paint-scenario-browser.ts'
import { extractPhaseMetricsInPage } from './first-paint-scenario-extract.ts'
import {
  HOT_CHANNEL_ID,
  ORG_A_ID,
  SCENARIO_SETTLE_MS,
  SCENARIO_TIMEOUT_MS,
  SWITCH_BACK_CHANNEL_2_ID,
  SWITCH_BACK_EXPECTED_ROWS_CAP,
  SWITCH_BACK_FIXTURE_HELD_ROWS,
  SWITCH_BACK_FIXTURE_SOURCE,
  SWITCH_BACK_TIMELINE_WINDOW_MS,
  classifySwitchBackRun,
  computeSwitchBackExpectedRowCount,
  resolveSwitchBackPostClickFailure,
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
