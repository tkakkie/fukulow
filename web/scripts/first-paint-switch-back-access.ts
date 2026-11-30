// Run one permission-sensitive switch-back in a fresh browser context.
import { setTimeout as delay } from 'node:timers/promises'
import type { Browser } from '@playwright/test'
import { extractPhaseMetricsInPage } from './first-paint-scenarios.ts'
import {
  ORG_A_ID,
  SCENARIO_SETTLE_MS,
  SCENARIO_TIMEOUT_MS,
  SWITCH_BACK_CHANNEL_2_ID,
  SWITCH_BACK_TIMELINE_WINDOW_MS,
  classifySwitchBackRun,
  type AccessSwitchBackRunMetrics,
  type AccessSwitchBackScenario,
  type PhaseMetricsSnapshot,
} from './first-paint-scenarios-summary.ts'
import {
  CONFIRMED_REFRESH_TIMEOUT_MS,
  holdAccessRefreshInPage,
  readAccessFramesInPage,
  refreshObservationInPage,
  releaseAccessRefreshInPage,
  returnToChannelInPage,
  switchToChannelInPage,
  unavailableFrameInPage,
  waitForAccessTimelineInPage,
  type AccessFrames,
} from './first-paint-switch-back-access-probe.ts'
import type { RevokedMembership, SwitchBackArm } from './first-paint-switch-back-fixture.ts'

type AccessRunOptions = {
  browser: Browser
  viewport: { width: number; height: number }
  storageState: NonNullable<Parameters<Browser['newContext']>[0]>['storageState']
  baseUrl: string
  scenario: AccessSwitchBackScenario
  arm: SwitchBackArm
  channelId: string
  expectedRowCount: number
  runNumber: number
  rttMs: number
  setRtt: (ms: number) => void
  membership?: RevokedMembership
  seedIds: string[]
  installProbe: (args: { expectedOrg: string; expectedChannel: string; trackAccessRefresh: boolean }) => void
}

export function accessRunMetrics(args: {
  scenario: AccessSwitchBackScenario
  arm: SwitchBackArm
  runNumber: number
  channelId: string
  expectedRowCount: number
  snapshot?: PhaseMetricsSnapshot
  frames?: AccessFrames | null
  refreshWaitMs?: number | null
  failureReason?: string | null
  forbiddenRowReported?: boolean
}): AccessSwitchBackRunMetrics {
  const { snapshot, frames } = args
  const revoked = args.scenario === 'switch-back-revoked'
  const guardEarlyPaint = args.scenario === 'switch-back-unconfirmed' && args.arm === 'after'
  const targetChannelMatched = snapshot?.pathname === `/o/${ORG_A_ID}/c/${args.channelId}`
  const rowPainted = Boolean(frames?.rowPainted || args.forbiddenRowReported)
  const rowPaintedBeforeSubscribed = Boolean(frames?.rowPaintedBeforeSubscribed ||
    (guardEarlyPaint && args.forbiddenRowReported))
  const exposureObserved = (revoked && rowPainted) || (guardEarlyPaint && rowPaintedBeforeSubscribed)

  const capture = classifySwitchBackRun({
    run: args.runNumber,
    expectedRowCount: args.expectedRowCount,
    targetChannelMatched,
    firstRowMs: snapshot?.firstRowMs ?? null,
    timelinePaintedMs: snapshot?.timelinePaintedMs ?? null,
    skeletonSeen: snapshot?.skeletonSeen ?? false,
    wsResubscribedMs: snapshot?.wsResubscribedMs ?? null,
    apiCalls: snapshot?.apiCalls ?? [],
    failureReason: args.failureReason ?? (snapshot && !frames?.targetFrames ? 'missing_return_frames' : null),
  })
  // A revoked Channel has no first-row milestone. Whether it shows the
  // unavailable state is a criterion, independent of capture validity.
  if (revoked && targetChannelMatched && frames?.targetFrames && capture.invalidReason === 'incomplete_page') {
    capture.valid = true
    capture.invalidReason = null
  }
  return {
    ...capture, rowPainted, rowPaintedBeforeSubscribed, exposureObserved,
    targetFrames: frames?.targetFrames ?? 0,
    unavailableShown: frames?.unavailableShown ?? false,
    refreshWaitMs: args.refreshWaitMs ?? null,
  }
}

export async function measureAccessSwitchBackRun(options: AccessRunOptions): Promise<AccessSwitchBackRunMetrics> {
  const revoked = options.scenario === 'switch-back-revoked'
  const confirmed = options.scenario === 'switch-back-confirmed'
  const unconfirmed = options.scenario === 'switch-back-unconfirmed'
  const c1Path = `/o/${ORG_A_ID}/c/${options.channelId}`
  const c2Path = `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`
  let restoreNeeded = false
  let forbiddenRowReported = false
  let refreshWaitMs: number | null = null
  let failureReason: string | null = null
  let snapshot: PhaseMetricsSnapshot | undefined
  let frames: AccessFrames | null = null

  try {
    if (revoked) await options.membership!.assertPresent()
    const context = await options.browser.newContext({ viewport: options.viewport, storageState: options.storageState })
    let releaseRefresh: (() => Promise<void>) | undefined
    try {
      const page = await context.newPage()
      await page.exposeFunction('__fpReportForbiddenRow', () => { forbiddenRowReported = true })
      await page.addInitScript(options.installProbe, {
        expectedOrg: ORG_A_ID, expectedChannel: options.channelId, trackAccessRefresh: true,
      })
      await page.goto(`${options.baseUrl}${c1Path}`, { waitUntil: 'commit', timeout: SCENARIO_TIMEOUT_MS })
      await page.waitForFunction(waitForAccessTimelineInPage, { path: c1Path, requireSubscribed: true }, { timeout: SCENARIO_TIMEOUT_MS })
      await page.waitForSelector(`li.channel-list__item[data-channel-id="${SWITCH_BACK_CHANNEL_2_ID}"] button.ui-list-row`, {
        state: 'attached', timeout: SCENARIO_TIMEOUT_MS,
      })
      await delay(SCENARIO_SETTLE_MS)
      if (unconfirmed) {
        releaseRefresh = async () => {
          await page.evaluate(releaseAccessRefreshInPage)
          releaseRefresh = undefined
        }
        await page.waitForFunction(holdAccessRefreshInPage, undefined, { timeout: SCENARIO_TIMEOUT_MS })
      }
      const leftAt = await page.evaluate(switchToChannelInPage, {
        expectedOrg: ORG_A_ID, expectedChannel: SWITCH_BACK_CHANNEL_2_ID, expectedUrlPrefix: c2Path,
      })
      if (leftAt === null) throw new Error('c2_button_not_found')
      await page.waitForFunction(waitForAccessTimelineInPage, { path: c2Path, requireSubscribed: false }, { timeout: SCENARIO_TIMEOUT_MS })
      if (!confirmed) await delay(SCENARIO_SETTLE_MS)

      const refreshArgs = { org: ORG_A_ID, leftAt, waitLimitMs: CONFIRMED_REFRESH_TIMEOUT_MS }
      if (confirmed) {
        const observation = await page.waitForFunction(refreshObservationInPage, refreshArgs, {
          timeout: CONFIRMED_REFRESH_TIMEOUT_MS,
        }).catch((error: unknown) => {
          if (error instanceof Error && error.name === 'TimeoutError') return null
          throw error
        })
        const value = await observation?.jsonValue()
        if (!value || value.refreshWaitMs === null) throw new Error('refresh_pair_timeout_40s')
        refreshWaitMs = value.refreshWaitMs
      }
      if (revoked) {
        restoreNeeded = true
        await options.membership!.revoke()
      }

      options.setRtt(options.rttMs)
      try {
        const returnAt = await page.evaluate(returnToChannelInPage, {
          phase: {
            expectedOrg: ORG_A_ID, expectedChannel: options.channelId, expectedUrlPrefix: c1Path,
            trackSkeleton: true, switchBackExpectedRowCount: options.expectedRowCount,
          },
          fromPath: c2Path, revoked,
          exposureBeforeSubscribed: unconfirmed && options.arm === 'after',
          seedIds: options.seedIds,
        })
        if (returnAt === null) throw new Error('c1_return_not_started')
        if (unconfirmed) {
          await releaseRefresh?.()
          const observation = await page.evaluate(refreshObservationInPage, { ...refreshArgs, returnAt })
          if (observation && observation.refreshCompleted) failureReason = 'refresh_completed_before_return'
        }
        try {
          if (revoked) {
            await page.waitForFunction(unavailableFrameInPage, undefined, { timeout: SCENARIO_TIMEOUT_MS })
          } else {
            await page.waitForFunction(waitForAccessTimelineInPage, {
              path: c1Path, requireSubscribed: false,
            }, { timeout: SCENARIO_TIMEOUT_MS })
          }
          await delay(SWITCH_BACK_TIMELINE_WINDOW_MS)
        } catch (error) {
          if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error
          if (!revoked) failureReason ??= 'incomplete_page'
        }
      } finally {
        await releaseRefresh?.().catch(() => {})
        frames = await page.evaluate(readAccessFramesInPage).catch(() => null)
        if (frames) {
          snapshot = await page.evaluate(extractPhaseMetricsInPage, { settleTimeoutMs: 500 }).catch(() => undefined)
          // The metric extraction can wait on in-flight API calls.
          frames = await page.evaluate(readAccessFramesInPage).catch(() => frames)
        }
      }
    } finally {
      await releaseRefresh?.().catch(() => {})
      await context.close()
    }
  } catch (error) {
    failureReason ??= error instanceof Error ? error.message.split('\n')[0]! : 'setup_or_navigation_error'
  } finally {
    options.setRtt(0)
    if (restoreNeeded) {
      try {
        await options.membership!.restore()
      } catch (error) {
        failureReason = error instanceof Error ? error.message.split('\n')[0]! : 'membership_restore_failed'
      }
    }
  }

  return accessRunMetrics({ ...options, snapshot, frames, refreshWaitMs, failureReason, forbiddenRowReported })
}
