import { setTimeout as delay } from 'node:timers/promises'
import type { Browser } from '@playwright/test'
import { applyRttProfile, waitForStartTimeline } from './first-paint-scenario-browser.ts'
import { extractPhaseMetricsInPage } from './first-paint-scenario-extract.ts'
import {
  CHANNEL_FIRST_VISIT_ID,
  HOT_CHANNEL_ID,
  ORG_A_ID,
  SCENARIO_SETTLE_MS,
  SCENARIO_TIMEOUT_MS,
  classifyChannelFirstVisitRun,
  type ChannelFirstVisitRunMetrics,
  type ScenarioNetworkProfile,
} from './first-paint-scenarios-summary.ts'

export async function measureChannelFirstVisitRun(options: {
  browser: Browser
  viewport: { width: number; height: number }
  storageState: NonNullable<Parameters<Browser['newContext']>[0]>['storageState']
  baseUrl: string
  network: ScenarioNetworkProfile
  runNumber: number
  requireAuthorLookup?: boolean
  installProbe: (args: { expectedOrg: string; expectedChannel: string }) => void
}): Promise<ChannelFirstVisitRunMetrics> {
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
    await page.waitForSelector(`li.channel-list__item[data-channel-id="${CHANNEL_FIRST_VISIT_ID}"] button.ui-list-row`, {
      state: 'attached',
      timeout: SCENARIO_TIMEOUT_MS,
    })
    await delay(SCENARIO_SETTLE_MS)

    // Step 2: Apply RTT profile only for the timed first visit to chan-a-51 (unknown deactivated senders).
    await applyRttProfile(cdp, options.network)

    const clickedTarget = await page.evaluate(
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
    })
    return classifyChannelFirstVisitRun(
      {
        run: options.runNumber,
        targetChannelMatched: snapshot.pathname === expectedTargetPath,
        timelineVisibleMs: snapshot.timelineVisibleMs,
        timelinePaintedMs: snapshot.timelinePaintedMs,
        firstNamedRowMs: snapshot.firstNamedRowMs,
        apiCalls: snapshot.apiCalls,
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
