import { readFileSync } from 'node:fs'

const loadPaths = ['/', '/o/:org/c/:channel']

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
    if (scenario !== 'load' && scenario !== 'org-switch' && scenario !== 'switch-back' && scenario !== 'channel-first-visit') {
      fail('Unknown first-paint scenario')
      continue
    }
    const expectedKeys = expectedSummaryKeys(scenario, result.rttProfilesMs)
    if (!expectedKeys) fail(`${scenario} requires rttProfilesMs with non-negative integer RTTs`)
    if (!Array.isArray(result.summaries) || result.summaries.length === 0) {
      fail(`${scenario} requires non-empty summaries`)
      continue
    }
    const firstVisit = scenario === 'channel-first-visit'
    const needsCaptureData = scenario === 'load' || firstVisit
    const checkRawCounts = needsCaptureData || Object.hasOwn(result, 'rawCells')
    const rawCells = isRecord(result.rawCells) ? result.rawCells : undefined
    if (firstVisit && !isRecord(result.channelFirstVisitSetup)) {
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
      if (!checkRawCounts) continue

      const samples = rawCells?.[key]
      if (!Array.isArray(samples) || samples.length !== runs || samples.length !== result.runsPerCell) {
        fail(`${key}: raw cell count must match runs and runsPerCell`)
        continue
      }
      if (!needsCaptureData) continue

      // Load records only completed captures and has no explicit validity count.
      for (const [sampleIndex, sample] of samples.entries()) {
        if (!isRecord(sample) || !Number.isFinite(sample.timelineVisibleMs) ||
            (firstVisit
              ? sample.valid !== true || sample.targetChannelMatched !== true || !Number.isFinite(sample.firstNamedRowMs)
              : !Number.isFinite(sample.timelinePaintedMs))) {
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
