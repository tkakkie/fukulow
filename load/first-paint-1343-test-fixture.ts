import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cellInvocations, phases, type Phase } from './first-paint-1343-cells.ts'
import type { Invocation } from './first-paint-1343-results.ts'
import type { ChannelFirstVisitRunMetrics } from '../web/scripts/first-paint-scenarios-summary.ts'

export const pins = {
  beforeSha: '1'.repeat(40),
  candidateSha: '2'.repeat(40),
  harnessSha: '3'.repeat(40),
  imageDigests: { before: 'sha256:' + '1'.repeat(64), after: 'sha256:' + '2'.repeat(64) },
}

export const timelinePath = 'GET /api/v1/orgs/{org}/channels/{channel}/timeline'
export const startupPath = 'GET /api/v1/orgs/{org}/startup'

function traffic(started: number) {
  return { started, completed: started, aborted: 0, serverResponded: started }
}

export function syntheticSample({ cell, arm }: Invocation, run: number): ChannelFirstVisitRunMetrics {
  const click = !cell.cancel
  const qualified = arm === 'after' && cell.rtt > 0 && !cell.control
  const speculative = qualified && click
  const reason = speculative ? 'speculative' : 'normal'
  return {
    run, valid: true, invalidReason: null, targetChannelMatched: click,
    firstNamedRowMs: click ? arm === 'after' && !cell.control && cell.rtt > 0 ? 90 : 100 : null,
    timelineVisibleMs: click ? 70 : null, timelinePaintedMs: click ? 75 : null,
    timelineEndMs: click ? 65 : null, authorsEndMs: click ? 80 : null, authorLag: click ? 15 : null,
    apiCalls: [],
    ...(cell.cancel && { cancelledFirstPageCalls: [] }),
    prefetchEvidence: {
      counts: { [startupPath]: { startup: traffic(1) }, ...(click && { [timelinePath]: { [reason]: traffic(1) } }) },
      requests: click ? 2 : 1, completed: click ? 2 : 1, aborted: 0,
      firstPages: click ? 1 : 0,
      pages: click ? [{ reason, started: speculative ? -49 : 1, headers: 52, ended: 65, aborted: false }] : [],
      cancelledFirstPageCalls: [],
      intentToActionMs: cell.lead,
      qualified: qualified ? 1 : 0,
      fast: arm === 'after' && (cell.control === 'fast-to-slow' || cell.rtt === 0 && !cell.control) ? 1 : 0,
      unknown: arm === 'after' && cell.control === 'unknown' ? 1 : 0,
      hits: speculative ? 1 : 0,
      misses: click && !speculative ? 1 : 0,
      invalidated: 0,
      claimMs: speculative ? 1 : null,
      projectionMs: speculative ? 69 : null,
      positioningReleasedMs: click ? 85 : null,
      subscribeSentMs: click ? 5 : null,
      subscribedMs: click ? 68 : null,
    },
  }
}

function syntheticResult(invocation: Invocation, phase: Phase, index: number) {
  const { arm, cell } = invocation
  const { runs, warmups } = phases[phase]
  const network = `rtt-${cell.rtt}ms`
  const summary = { scenario: 'channel-first-visit', network, cache: 'warm', runs, validRuns: Number(runs) }
  const samples = Array.from({ length: runs }, (_, i) => syntheticSample(invocation, i + 1))
  return {
    scenario: 'channel-first-visit', arm, rttProfilesMs: [cell.rtt],
    scenarioOptions: { arm, requireAuthorLookup: true, intentDelayMs: cell.lead, intentControl: cell.control, intentCancel: cell.cancel },
    runsPerCell: runs, warmupRuns: warmups, scenarioWarmupRunsPerProfile: warmups,
    summaries: [summary], rawCells: { [`channel-first-visit|${network}|warm`]: samples },
    sourceSha: arm === 'before' ? pins.beforeSha : pins.candidateSha, commit: pins.harnessSha,
    imageDigest: pins.imageDigests[arm], measuredAt: new Date(1_000 * index).toISOString(),
    channelFirstVisitSetup: { sha256: 'fixture' }, dataset: { source: 'seed' }, host: { platform: 'linux' },
    proxy: 'caddy', postgresVersion: '18', viewport: { width: 1280, height: 720 }, cdpThrottleProfile: {},
  }
}

export function writeResults(directory: string, phase: Phase,
  edit?: (invocation: Invocation, result: ReturnType<typeof syntheticResult>, samples: ChannelFirstVisitRunMetrics[]) => void) {
  writeFileSync(join(directory, 'first-paint-1343-pins.json'), JSON.stringify(pins))
  for (const [index, invocation] of cellInvocations(phase).entries()) {
    const result = syntheticResult(invocation, phase, index)
    edit?.(invocation, result, Object.values(result.rawCells)[0])
    const output = join(directory, invocation.directory)
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'results.json'), JSON.stringify(result))
  }
}
