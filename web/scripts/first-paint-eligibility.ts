import { readFileSync } from 'node:fs'

const loadPaths = ['/', '/o/:org/c/:channel']
// Kept local so the gate stays one self-contained file that runners can pin by hash (#1249).
const accessSwitchBackScenarios = ['switch-back-confirmed', 'switch-back-unconfirmed', 'switch-back-revoked'] as const
type AccessSwitchBackScenario = typeof accessSwitchBackScenarios[number]
function isAccessSwitchBackScenario(value: string): value is AccessSwitchBackScenario {
  return accessSwitchBackScenarios.some((scenario) => scenario === value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function summaryKey(scenario: unknown, summary: Record<string, unknown>): string | undefined {
  const { network, cache, pathLabel } = summary
  if (typeof network !== 'string' || !/^(unthrottled|throttled|rtt-\d+ms)$/.test(network)) return
  if (scenario === 'load' && summary.scenario === undefined &&
      typeof pathLabel === 'string' && loadPaths.includes(pathLabel) && (cache === 'cold' || cache === 'warm')) {
    return `${pathLabel}|${network}|${cache}`
  }
  if (scenario !== 'load' && summary.scenario === scenario && cache === 'warm') {
    return `${scenario}|${network}|${cache}`
  }
}

function expectedSummaryKeys(scenario: string, profiles: unknown): Set<string> | undefined {
  let networks: string[]
  if (scenario === 'load' && profiles === undefined) {
    networks = ['unthrottled', 'throttled']
  } else if (Array.isArray(profiles) && profiles.length > 0 &&
      profiles.every((rtt) => Number.isInteger(rtt) && rtt >= 0)) {
    networks = profiles.map((rtt) => `rtt-${rtt}ms`)
  } else {
    return
  }

  return new Set(networks.flatMap((network) => scenario === 'load'
    ? loadPaths.flatMap((path) => [`${path}|${network}|cold`, `${path}|${network}|warm`])
    : [`${scenario}|${network}|warm`]))
}

function hasAccessExposure(scenario: AccessSwitchBackScenario, result: Record<string, unknown>): boolean {
  if (Array.isArray(result.summaries) &&
      result.summaries.some((summary) => isRecord(summary) && summary.exposureObserved === true)) return true
  if (!isRecord(result.rawCells)) return false
  const guardEarlyPaint = scenario === 'switch-back-unconfirmed' && result.arm !== 'before'
  return Object.values(result.rawCells).some((runs) => Array.isArray(runs) && runs.some((run) => {
    if (!isRecord(run)) return false
    return run.exposureObserved === true ||
      (scenario === 'switch-back-revoked' && run.rowPainted === true) ||
      (guardEarlyPaint && run.rowPaintedBeforeSubscribed === true)
  }))
}

function checkProxySelfTest(delayProxy: unknown, key: string, fail: (message: string) => void) {
  const selfTests = isRecord(delayProxy) ? delayProxy.selfTests : undefined
  const check = isRecord(selfTests) ? selfTests[key] : undefined
  for (const protocol of ['http', 'websocket']) {
    const protocolCheck = isRecord(check) ? check[protocol] : undefined
    if (!isRecord(protocolCheck) || protocolCheck.passed !== true) {
      fail(`${key}: delay-proxy ${protocol} self-test must pass`)
    }
  }
}

export function checkFirstPaintEligibility(results: readonly unknown[]): { ok: boolean; failures: string[] } {
  if (results.length === 0) return { ok: false, failures: ['No rehearsal results supplied'] }

  const failures: string[] = []
  for (const [index, result] of results.entries()) {
    const fail = (message: string) => failures.push(`Result ${index + 1}: ${message}`)
    if (!isRecord(result)) {
      fail('Expected a results object')
      continue
    }
    // The default load report has no scenario field.
    const scenario = result.scenario === undefined ? 'load' : result.scenario
    const accessSwitchBack = typeof scenario === 'string' && isAccessSwitchBackScenario(scenario)
    if (!accessSwitchBack && scenario !== 'load' && scenario !== 'org-switch' &&
        scenario !== 'switch-back' && scenario !== 'channel-first-visit' && scenario !== 'topic-first-open') {
      fail('Unknown first-paint scenario')
      continue
    }
    // Scan every recorded cell before interpreting its keys or validity counts.
    if (accessSwitchBack && hasAccessExposure(scenario, result)) {
      fail(`${scenario}: exposure_observed`)
      continue
    }
    const expectedKeys = expectedSummaryKeys(scenario, result.rttProfilesMs)
    if (!expectedKeys) fail(`${scenario} requires rttProfilesMs with non-negative integer RTTs`)
    const revoked = scenario === 'switch-back-revoked'
    const profiles = result.rttProfilesMs
    if (revoked) {
      if (result.arm !== 'after') fail(`${scenario} requires the after arm`)
      if (expectedKeys && (!Array.isArray(profiles) || profiles.length !== 1 || profiles[0] !== 0)) {
        fail(`${scenario} requires a single 0 ms RTT profile`)
      }
    } else if (accessSwitchBack) {
      if (result.arm !== 'before' && result.arm !== 'after') fail(`${scenario} requires the before or after arm`)
      if (expectedKeys && (!Array.isArray(profiles) || profiles.length !== 3 ||
          ![0, 80, 250].every((rtt) => profiles.includes(rtt)))) {
        fail(`${scenario} requires RTT profiles of 0, 80, and 250 ms`)
      }
    }
    if (!Array.isArray(result.summaries) || result.summaries.length === 0) {
      fail(`${scenario} requires non-empty summaries`)
      continue
    }
    const firstVisit = scenario === 'channel-first-visit' || scenario === 'topic-first-open'
    const cancelMode = firstVisit && isRecord(result.scenarioOptions) ? result.scenarioOptions.intentCancel : undefined
    const cancelRun = cancelMode === 'move' || cancelMode === 'leave'
    if (cancelMode !== undefined && !cancelRun) fail(`${scenario}: unknown intent cancel mode`)
    const needsCaptureData = scenario === 'load' || firstVisit
    const checkRawCounts = accessSwitchBack || needsCaptureData || Object.hasOwn(result, 'rawCells')
    const rawCells = isRecord(result.rawCells) ? result.rawCells : undefined
    if (scenario === 'channel-first-visit' && !isRecord(result.channelFirstVisitSetup)) {
      fail('channel-first-visit requires channelFirstVisitSetup')
    }

    const keys = new Set<string>()
    for (const [cellIndex, summary] of result.summaries.entries()) {
      const key = isRecord(summary) ? summaryKey(scenario, summary) : undefined
      if (!isRecord(summary) || key === undefined) {
        fail(`${scenario} summary ${cellIndex + 1} has an unknown shape`)
        continue
      }
      if (keys.has(key)) fail(`${key}: duplicate summary`)
      keys.add(key)
      if (expectedKeys && !expectedKeys.has(key)) fail(`${key}: unexpected summary`)
      const { runs, validRuns } = summary
      if (typeof runs !== 'number' || !Number.isInteger(runs) || runs <= 0) {
        fail(`${key}: runs must be a positive integer`)
      } else if ((scenario !== 'load' || Object.hasOwn(summary, 'validRuns')) && validRuns !== runs) {
        fail(`${key}: expected all ${runs} runs valid, found ${typeof validRuns === 'number' ? validRuns : 'no valid run count'}`)
      }
      if (Object.hasOwn(summary, 'comparisonStatus') && summary.comparisonStatus !== 'eligible') {
        fail(`${key}: comparisonStatus must be eligible`)
      }
      if (accessSwitchBack) {
        if (summary.exposureObserved !== false) fail(`${key}: exposureObserved must be false`)
        checkProxySelfTest(result.delayProxy, key, fail)
      }
      if (revoked && summary.unavailableShownCount !== runs) {
        fail(`${key}: unavailableShownCount must match runs`)
      }
      if (!checkRawCounts) continue

      const samples = rawCells?.[key]
      if (!Array.isArray(samples) || samples.length !== runs || samples.length !== result.runsPerCell) {
        fail(`${key}: raw cell count must match runs and runsPerCell`)
        continue
      }
      if (accessSwitchBack) {
        for (const [sampleIndex, sample] of samples.entries()) {
          const runLabel = `${key}: raw run ${sampleIndex + 1}`
          if (!isRecord(sample) || sample.valid !== true) {
            fail(`${runLabel} must be valid`)
            continue
          }
          if (sample.exposureObserved !== false) fail(`${runLabel}: exposureObserved must be false`)
          if (scenario === 'switch-back-unconfirmed' && result.arm !== 'before' &&
              sample.rowPaintedBeforeSubscribed !== false) {
            fail(`${runLabel}: rowPaintedBeforeSubscribed must be false`)
          }
          if (revoked) {
            if (sample.rowPainted !== false) fail(`${runLabel}: rowPainted must be false`)
            if (typeof sample.targetFrames !== 'number' || !Number.isInteger(sample.targetFrames) || sample.targetFrames <= 0) {
              fail(`${runLabel} requires sampled targetFrames`)
            }
            if (sample.unavailableShown !== true) fail(`${runLabel} must show the unavailable state`)
          } else if (!Number.isFinite(sample.firstRowMs)) {
            fail(`${runLabel} requires finite firstRowMs`)
          }
        }
        continue
      }
      if (!needsCaptureData) continue

      // Load records only completed captures and has no explicit validity count.
      for (const [sampleIndex, sample] of samples.entries()) {
        const validCapture = isRecord(sample) && (cancelRun
          ? sample.valid === true && Array.isArray(sample.cancelledFirstPageCalls) &&
            sample.cancelledFirstPageCalls.every((call) => isRecord(call) && typeof call.inFlightAtCancel === 'boolean' &&
              typeof call.outcome === 'string' && ['completed', 'aborted', 'failed', 'pending'].includes(call.outcome))
          : Number.isFinite(sample.timelineVisibleMs) && (firstVisit
              ? sample.valid === true && sample.targetChannelMatched === true && Number.isFinite(sample.firstNamedRowMs)
              : Number.isFinite(sample.timelinePaintedMs)))
        if (!validCapture) {
          fail(`${key}: raw run ${sampleIndex + 1} has invalid capture data`)
        }
      }
    }
    if (expectedKeys) {
      for (const key of expectedKeys) {
        if (!keys.has(key)) fail(`${key}: missing summary`)
      }
    }
    if (rawCells) {
      for (const key of Object.keys(rawCells)) {
        if (!keys.has(key)) fail(`${key}: raw cell has no summary`)
      }
    }
  }
  return { ok: failures.length === 0, failures }
}

if (import.meta.main) {
  const paths = process.argv.slice(2)
  if (paths.length === 0) {
    console.error('Usage: node web/scripts/first-paint-eligibility.ts <results.json>...')
    process.exitCode = 1
  }
  for (const path of paths) {
    try {
      const result: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const { ok, failures } = checkFirstPaintEligibility([result])
      if (!ok) process.exitCode = 1
      for (const failure of failures) console.error(`${path}: ${failure}`)
    } catch (error) {
      console.error(`${path}: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  }
}
