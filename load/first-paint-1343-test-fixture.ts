import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cellInvocations, type Phase } from './first-paint-1343-cells.ts'
import type { Invocation } from './first-paint-1343-results.ts'
import { CHANNEL_FIRST_VISIT_ID, HOT_CHANNEL_ID, ORG_A_ID, parseRequireAuthorLookup, type ChannelFirstVisitRunMetrics } from '../web/scripts/first-paint-scenarios-summary.ts'
import { prefetchHostFilename, type RunHost } from './first-paint-1343-host-record.ts'
import type { RequestStart } from './first-paint-1343-capture.ts'
import { sets796 } from './harness-core/frequency-layout.ts'
import { formatHostBusy } from './launcher/host-busy.ts'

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
  const initialUrl = `https://fixture.test/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`
  const targetTimeline = `https://fixture.test/api/v1/orgs/${ORG_A_ID}/channels/${CHANNEL_FIRST_VISIT_ID}/timeline`
  const requests: RequestStart[] = [{
    id: 1, url: `https://fixture.test/api/v1/orgs/${ORG_A_ID}/startup`, purpose: 'ordinary',
    reason: 'startup', at: 1, lineage: null, afterCancel: false, aborted: false,
  }]
  if (click) requests.push({
    id: 2, url: targetTimeline, purpose: speculative ? 'speculative' : 'ordinary',
    reason, at: speculative ? 101 : 101 + cell.lead,
    lineage: speculative ? { intentId: 1, attempt: 1 } : null, afterCancel: false, aborted: false,
  })
  const action = 100 + cell.lead
  const snapshot = { intentId: 1, controllers: arm === 'after' ? 1 : 0, timers: 0, callbacks: 0, queuedFetches: 0, inFlight: 0 }
  return {
    run, valid: true, invalidReason: null, targetChannelMatched: click,
    firstNamedRowMs: click ? arm === 'after' && !cell.control && cell.rtt > 0 ? 90 : 100 : null,
    timelineVisibleMs: click ? 70 : null, timelinePaintedMs: click ? 75 : null,
    timelineEndMs: click ? 65 : null, authorsEndMs: null, authorLag: click ? 0 : null,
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
      capture: {
        version: 1, intentId: 1, startedAt: 100, cancelledAt: click ? null : action,
        endedAt: action + 2_005, wallEndMs: 50_000, initialUrl, targetTimeline, requests,
        fetchGets: requests.map(row => ({ url: row.url, requestId: row.id, reason: null })),
        networkGets: [
          { id: 'document', url: initialUrl, source: 'Document', reason: 'navigation', redirected: false },
          ...requests.map(row => ({ id: String(row.id), url: row.url, source: 'Fetch', reason: null, redirected: false })),
        ],
        cancel: click ? null : { atCancel: { ...snapshot, at: action + 1 }, atEnd: { ...snapshot, at: action + 2_003 } },
      },
    },
  }
}

function syntheticResult(invocation: Invocation, index: number) {
  const { arm, cell, env } = invocation
  const runs = Number(env.FIRST_PAINT_RUNS)
  const warmups = Number(env.FIRST_PAINT_WARMUP)
  const requireAuthorLookup = parseRequireAuthorLookup(env.FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP)
  const network = `rtt-${cell.rtt}ms`
  const summary = { scenario: 'channel-first-visit', network, cache: 'warm', runs, validRuns: runs }
  const samples = Array.from({ length: runs }, (_, i) => syntheticSample(invocation, i + 1))
  return {
    scenario: 'channel-first-visit', arm, rttProfilesMs: [cell.rtt],
    scenarioOptions: { arm, requireAuthorLookup, intentDelayMs: cell.lead, intentControl: cell.control, intentCancel: cell.cancel },
    runsPerCell: runs, warmupRuns: warmups, scenarioWarmupRunsPerProfile: warmups,
    summaries: [summary], rawCells: { [`channel-first-visit|${network}|warm`]: samples },
    sourceSha: arm === 'before' ? pins.beforeSha : pins.candidateSha, commit: pins.harnessSha,
    imageDigest: pins.imageDigests[arm], measuredAt: new Date(1_000 * index).toISOString(),
    channelFirstVisitSetup: { sha256: 'fixture' }, dataset: { source: 'seed' }, host: { platform: 'linux' },
    proxy: 'caddy', postgresVersion: '18', viewport: { width: 1280, height: 720 }, cdpThrottleProfile: {},
  }
}

function syntheticHost(result: ReturnType<typeof syntheticResult>): RunHost {
  const placement = {
    browser: { pid: 11, cpus: [...sets796.client] },
    app: { pid: 12, cpus: [...sets796.server] },
    postgres: { pid: 13, cpus: [...sets796.server] },
  }
  const boundary = {
    at: result.measuredAt, idle: { load15: 1, workers: [], foreignContainers: [] },
    busy: { path: '/runs/HOST-BUSY', job: 'first-paint', session: 'session', present: true,
      marker: { text: formatHostBusy('queue', ['first-paint'], new Date(0), 'session'), identity: '1:2:3' } },
  }
  return {
    version: 1, browser: { version: '141.0.74.1', product: 'HeadlessChrome/141.0.74.1', revision: '@' + 'a'.repeat(40) },
    run: { measuredAt: result.measuredAt, commit: result.commit, sourceSha: result.sourceSha, imageDigest: result.imageDigest, arm: result.arm },
    before: boundary, after: structuredClone(boundary), placement: { before: placement, after: structuredClone(placement) },
  }
}

export function writeResults(directory: string, phase: Phase,
  edit?: (invocation: Invocation, result: ReturnType<typeof syntheticResult>, samples: ChannelFirstVisitRunMetrics[], host: RunHost) => void) {
  writeFileSync(join(directory, 'first-paint-1343-pins.json'), JSON.stringify(pins))
  for (const [index, invocation] of cellInvocations(phase).entries()) {
    const result = syntheticResult(invocation, index)
    const host = syntheticHost(result)
    edit?.(invocation, result, Object.values(result.rawCells)[0], host)
    const output = join(directory, invocation.directory)
    mkdirSync(output, { recursive: true })
    writeFileSync(join(output, 'results.json'), JSON.stringify(result))
    writeFileSync(join(output, prefetchHostFilename), JSON.stringify(host))
  }
}
