// Collect the H1 switch-back cells and their setup diagnostics.
import type { APIRequestContext, Browser } from '@playwright/test'
import { startDelayProxy } from './first-paint-delay-proxy.ts'
import { verifyProxyDelay, type ProxyDelayCheck } from './first-paint-delay-proxy-check.ts'
import { verifySwitchBackExpectedRowCount } from './first-paint-scenarios.ts'
import {
  HOT_CHANNEL_ID,
  ORG_A_ID,
  SWITCH_BACK_FIXTURE_HELD_ROWS,
  computeSwitchBackExpectedRowCount,
  summarizeAccessSwitchBackCell,
  type AccessSwitchBackRunMetrics,
  type AccessSwitchBackScenario,
  type ScenarioNetworkProfile,
} from './first-paint-scenarios-summary.ts'
import { accessRunMetrics, measureAccessSwitchBackRun } from './first-paint-switch-back-access.ts'
import {
  CONFIRMED_SWITCH_BACK_ARMS,
  ORDINARY_CHANNEL_MESSAGE_COUNT,
  PRIVATE_CHANNEL_ID,
  PRIVATE_CHANNEL_NUMBER,
  createRevokedMembership,
  seedMessageIds,
  verifySwitchBackAccess,
} from './first-paint-switch-back-fixture.ts'

export function validateAccessSwitchBackConfig(
  scenario: AccessSwitchBackScenario,
  sourceSha: string,
  profiles: ScenarioNetworkProfile[],
) {
  const arm = sourceSha === CONFIRMED_SWITCH_BACK_ARMS.before ? 'before'
    : sourceSha === CONFIRMED_SWITCH_BACK_ARMS.after ? 'after' : null
  if (arm === null) throw new Error('Set FIRST_PAINT_SOURCE_SHA to the approved #1183 arm revision')
  if (scenario === 'switch-back-revoked' && arm !== 'after') {
    throw new Error('switch-back-revoked requires the after arm')
  }
  const expected = scenario === 'switch-back-revoked' ? [0] : [0, 80, 250]
  if (profiles.length !== expected.length || expected.some((ms) => !profiles.some((profile) => profile.rttMs === ms && profile.label === `rtt-${ms}ms`))) {
    throw new Error(`Set FIRST_PAINT_RTT_MS=${expected.join(',')} for ${scenario}`)
  }
  return arm
}

export function proxySetupFailure(check: Pick<ProxyDelayCheck, 'http' | 'websocket'>): string | null {
  return check.http.passed && check.websocket.passed ? null : 'proxy_self_test_failed'
}

export async function collectAccessSwitchBackCells(options: {
  scenario: AccessSwitchBackScenario
  sourceSha: string
  apiContext: APIRequestContext
  ownerContext?: APIRequestContext
  browser: Browser
  upstreamUrl: string
  storageState: Awaited<ReturnType<APIRequestContext['storageState']>>
  viewport: { width: number; height: number }
  networkProfiles: ScenarioNetworkProfile[]
  runsPerCell: number
  warmupRuns: number
  warmup: (baseUrl: string, targetPath: string) => Promise<void>
  installProbe: Parameters<typeof measureAccessSwitchBackRun>[0]['installProbe']
}) {
  const { scenario, apiContext, networkProfiles, storageState } = options
  const revoked = scenario === 'switch-back-revoked'
  const arm = validateAccessSwitchBackConfig(scenario, options.sourceSha, networkProfiles)
  const channelId = revoked ? PRIVATE_CHANNEL_ID : HOT_CHANNEL_ID
  const fixtureHeldRows = revoked ? ORDINARY_CHANNEL_MESSAGE_COUNT : SWITCH_BACK_FIXTURE_HELD_ROWS
  const membership = options.ownerContext && createRevokedMembership(options.ownerContext, apiContext)
  let seedAccess: Awaited<ReturnType<typeof verifySwitchBackAccess>> | null = null
  let switchBackReadiness: Awaited<ReturnType<typeof verifySwitchBackExpectedRowCount>> | null = null
  let fixtureFailure: string | null = null
  try {
    if (revoked && !membership) throw new Error('missing_seed_owner_session')
    seedAccess = await verifySwitchBackAccess(apiContext, revoked)
    switchBackReadiness = await verifySwitchBackExpectedRowCount(apiContext, { channelId, fixtureHeldRows })
  } catch (error) {
    fixtureFailure = error instanceof Error ? error.message.split('\n')[0]! : 'seed_fixture_failed'
  }

  const seedIds = seedMessageIds(revoked ? PRIVATE_CHANNEL_NUMBER : 2)
  const summaries: Array<ReturnType<typeof summarizeAccessSwitchBackCell>> = []
  const rawCells: Record<string, AccessSwitchBackRunMetrics[]> = {}
  const proxySelfTests: Record<string, ProxyDelayCheck> = {}
  const url = new URL(options.upstreamUrl)
  const proxy = await startDelayProxy(url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80)
  try {
    url.port = String(proxy.port)
    const baseUrl = url.origin
    const cookie = storageState.cookies.map(({ name, value }) => `${name}=${value}`).join('; ')
    for (const network of networkProfiles) {
      const key = `${scenario}|${network.label}|warm`
      const rttMs = network.rttMs!
      const check = await verifyProxyDelay(proxy, rttMs, {
        baseUrl, cookie, wsPath: `/api/v1/orgs/${ORG_A_ID}/ws`,
      })
      proxySelfTests[key] = check
      let failureReason = fixtureFailure ?? proxySetupFailure(check)
      if (failureReason === null) {
        try {
          console.log(`Warming scenario=${scenario} network=${network.label} with ${options.warmupRuns} unthrottled navigations...`)
          await options.warmup(baseUrl, `/o/${ORG_A_ID}/c/${channelId}`)
        } catch (error) {
          console.error('Switch-back warm-up failed:', error)
          failureReason = 'warmup_failed'
        }
      }

      const runs: AccessSwitchBackRunMetrics[] = []
      const expectedRowCount = switchBackReadiness?.expectedRowCount ?? null
      console.log(`Collecting scenario=${scenario} network=${network.label} (${options.runsPerCell} runs)...`)
      for (let runNumber = 1; runNumber <= options.runsPerCell; runNumber++) {
        if (failureReason !== null || expectedRowCount === null) {
          runs.push(accessRunMetrics({
            scenario, arm, runNumber, channelId,
            expectedRowCount: expectedRowCount ?? computeSwitchBackExpectedRowCount(fixtureHeldRows),
            failureReason: failureReason ?? 'missing_seed_readiness',
          }))
        } else {
          runs.push(await measureAccessSwitchBackRun({
            ...options, arm, runNumber, channelId, expectedRowCount, seedIds, membership,
            baseUrl, rttMs, setRtt: proxy.setRtt,
          }))
        }
      }
      rawCells[key] = runs
      summaries.push(summarizeAccessSwitchBackCell(scenario, network, runs))
    }
    return {
      arm, baseUrl, seedAccess, switchBackReadiness, summaries, rawCells,
      scenarioWarmupRunsPerProfile: options.warmupRuns,
      delayProxy: { bandwidth: 'unlimited', phase: 'timed-return', selfTests: proxySelfTests },
    }
  } finally {
    await proxy.close()
  }
}

