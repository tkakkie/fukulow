import { setTimeout as delay } from 'node:timers/promises'
import type { Browser } from '@playwright/test'
import { applyRttProfile, waitForStartTimeline } from './first-paint-scenario-browser.ts'
import { extractPhaseMetricsInPage } from './first-paint-scenario-extract.ts'
import {
  HOT_CHANNEL_ID,
  ORG_A_ID,
  ORG_B_ID,
  SCENARIO_SETTLE_MS,
  SCENARIO_TIMEOUT_MS,
  classifyOrgSwitchRun,
  isOrgBChannelPathname,
  type OrgSwitchRunMetrics,
  type ScenarioNetworkProfile,
} from './first-paint-scenarios-summary.ts'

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
