// In-SPA perceived-speed scenarios for #1184 (org-switch), #1183 (switch-back), and #1181 (channel-first-visit).
import { setTimeout as delay } from 'node:timers/promises'
import type { APIRequestContext, Browser, CDPSession, Page } from '@playwright/test'
import {
  summarizeNumbers,
  summarizeOptionalNumbers,
  type NetworkProfileLabel,
  type PercentileSummary,
} from './first-paint-summary.ts'

export type FirstPaintScenario = 'load' | 'org-switch' | 'switch-back' | 'channel-first-visit'

export const ORG_A_ID = '00000000-0000-4000-8000-00000000000a'
export const ORG_B_ID = '00000000-0000-4000-8000-00000000000b'
// md5('chan-a-1')::uuid from load/hot-plans/seed.sql (100,000 Messages, 2,000 Topics)
export const HOT_CHANNEL_ID = '386df2c5-c664-ee3d-2a08-b1c9f0a0275c'
// md5('chan-a-2')::uuid from load/hot-plans/seed.sql (public, 2,000 Messages)
export const SWITCH_BACK_CHANNEL_2_ID = 'c8f95850-2ba5-55c4-7f59-c8f571eb9791'
// md5('chan-a-51')::uuid from load/hot-plans/seed.sql (public, 200 Messages from 20 deactivated Members)
export const CHANNEL_FIRST_VISIT_ID = '141bacc9-1530-ccaf-a545-e45aa4b4e2bc'

export const SCENARIO_TIMEOUT_MS = 30_000
export const SCENARIO_SETTLE_MS = 1_000
export const SCENARIO_WARMUP_RUNS = 2
export const SWITCH_BACK_TIMELINE_WINDOW_MS = 2_000
export const SWITCH_BACK_EXPECTED_ROWS_CAP = 50
export const SWITCH_BACK_FIXTURE_SOURCE = 'load/hot-plans/seed.sql'
export const SWITCH_BACK_FIXTURE_HELD_ROWS = 100_000

export type SwitchBackReadinessConfig = {
  source: string
  fixtureHeldRows: number
  expectedRowCount: number
  serverWindowRows: number
  verifiedBeforeWarmup: true
}

export function computeSwitchBackExpectedRowCount(serverHeldRows: number): number {
  if (!Number.isInteger(serverHeldRows) || serverHeldRows < 0) {
    throw new Error(`Invalid serverHeldRows "${serverHeldRows}"; expected a non-negative integer.`)
  }
  return Math.min(SWITCH_BACK_EXPECTED_ROWS_CAP, serverHeldRows)
}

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

// Org B has 10 public Channels and 0 private Channels / Topics.
// Inserting into users triggers unread_member_access (202611110201_unread_access.sql),
// which initializes channel_read_positions for every public Channel in Org B automatically.
export const ORG_B_MEMBER_SETUP_SQL = `INSERT INTO users (organization_id, id, name, role, account_id)
VALUES (
  '${ORG_B_ID}',
  md5('user-b-m2')::uuid,
  'Member B2',
  'member',
  md5('acct-a-2')::uuid
)
ON CONFLICT (organization_id, account_id) DO NOTHING;`

export function parseScenario(raw: string | undefined): FirstPaintScenario {
  const trimmed = raw?.trim()
  if (!trimmed || trimmed === 'load') return 'load'
  if (trimmed === 'org-switch' || trimmed === 'switch-back' || trimmed === 'channel-first-visit') return trimmed
  throw new Error(
    `Invalid FIRST_PAINT_SCENARIO value "${trimmed}"; expected one of: load, org-switch, switch-back, channel-first-visit.`,
  )
}

export type ScenarioNetworkProfile = {
  label: NetworkProfileLabel
  rttMs: number | null
  cdp: {
    offline: false
    latency: number
    downloadThroughput: number
    uploadThroughput: number
  } | null
}

export type ScenarioApiCall = {
  method: string
  path: string
  start: number
  duration: number
  status: number
}

export type ScenarioApiSummary = {
  count: number
  start: PercentileSummary
  duration: PercentileSummary
}

export type PhaseMetricsSnapshot = {
  pathname: string
  phaseStartMs: number
  timelineVisibleMs: number | null
  timelinePaintedMs: number | null
  firstNamedRowMs: number | null
  firstRowMs: number | null
  skeletonSeen: boolean
  wsResubscribedMs: number | null
  apiCalls: ScenarioApiCall[]
}

export type OrgSwitchRawCapture = {
  run: number
  targetChannelIsOrgB: boolean
  timelineVisibleMs: number | null
  timelinePaintedMs: number | null
  firstNamedRowMs: number | null
  apiCalls: ScenarioApiCall[]
  failureReason?: string | null
}

export type OrgSwitchRunMetrics = {
  run: number
  valid: boolean
  invalidReason: string | null
  targetChannelIsOrgB: boolean
  timelineVisibleMs: number | null
  timelinePaintedMs: number | null
  firstNamedRowMs: number | null
  startupCalls: number
  orgReadEndMs: number | null
  startupStartMs: number | null
  startupStartsBeforeOrgReadEnd: boolean
  apiCalls: ScenarioApiCall[]
}

export type OrgSwitchCellSummary = {
  scenario: 'org-switch'
  network: NetworkProfileLabel
  rttMs: number | null
  cache: 'warm'
  runs: number
  validRuns: number
  invalidRuns: number
  invalidReasons: Record<string, number>
  timelineVisibleMs: PercentileSummary | null
  timelinePaintedMs: PercentileSummary | null
  firstNamedRowMs: PercentileSummary | null
  startupCalls: PercentileSummary | null
  startupStartsBeforeOrgReadEndCount: number
  targetChannelIsOrgBCount: number
  apiByPath: Record<string, ScenarioApiSummary>
}

export type SwitchBackRawCapture = {
  run: number
  expectedRowCount?: number
  targetChannelMatched: boolean
  firstRowMs: number | null
  timelinePaintedMs: number | null
  skeletonSeen: boolean
  wsResubscribedMs: number | null
  apiCalls: ScenarioApiCall[]
  failureReason?: string | null
}

export type SwitchBackRunMetrics = {
  run: number
  valid: boolean
  invalidReason: string | null
  expectedRowCount: number
  targetChannelMatched: boolean
  firstRowMs: number | null
  timelinePaintedMs: number | null
  skeletonSeen: boolean
  listTimelineCalls: number
  wsResubscribedMs: number | null
  apiCalls: ScenarioApiCall[]
}

export type SwitchBackComparisonStatus = 'eligible' | 'INCONCLUSIVE'

export type SwitchBackComparisonEligibility = {
  status: SwitchBackComparisonStatus
  metEligible: boolean
  reasons: string[]
}

export type SwitchBackCellSummary = {
  scenario: 'switch-back'
  network: NetworkProfileLabel
  rttMs: number | null
  cache: 'warm'
  runs: number
  validRuns: number
  invalidRuns: number
  incompletePageCount: number
  readinessFailureCount: number
  metEligible: boolean
  comparisonStatus: SwitchBackComparisonStatus
  ineligibleReason: string | null
  invalidReasons: Record<string, number>
  expectedRowCount: number | null
  firstRowMs: PercentileSummary | null
  timelinePaintedMs: PercentileSummary | null
  wsResubscribedMs: PercentileSummary | null
  listTimelineCalls: PercentileSummary | null
  skeletonSeenCount: number
  targetChannelMatchedCount: number
  apiByPath: Record<string, ScenarioApiSummary>
}

export type ChannelFirstVisitRawCapture = {
  run: number
  targetChannelMatched: boolean
  timelineVisibleMs: number | null
  timelinePaintedMs: number | null
  firstNamedRowMs: number | null
  apiCalls: ScenarioApiCall[]
  failureReason?: string | null
}

export type ChannelFirstVisitRunMetrics = {
  run: number
  valid: boolean
  invalidReason: string | null
  targetChannelMatched: boolean
  timelineVisibleMs: number | null
  timelinePaintedMs: number | null
  firstNamedRowMs: number | null
  timelineEndMs: number | null
  authorsEndMs: number | null
  authorLag: number | null
  apiCalls: ScenarioApiCall[]
}

export type ChannelFirstVisitCellSummary = {
  scenario: 'channel-first-visit'
  network: NetworkProfileLabel
  rttMs: number | null
  cache: 'warm'
  runs: number
  validRuns: number
  invalidRuns: number
  invalidReasons: Record<string, number>
  timelineVisibleMs: PercentileSummary | null
  timelinePaintedMs: PercentileSummary | null
  firstNamedRowMs: PercentileSummary | null
  timelineEndMs: PercentileSummary | null
  authorsEndMs: PercentileSummary | null
  authorLag: PercentileSummary | null
  authorLagP90: number | null
  targetChannelMatchedCount: number
  apiByPath: Record<string, ScenarioApiSummary>
}

const ORG_B_CHANNEL_PATH_RE = new RegExp(
  `^/o/${ORG_B_ID}/c/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
  'i',
)

export function isOrgBChannelPathname(pathname: string): boolean {
  return ORG_B_CHANNEL_PATH_RE.test(pathname)
}

export function classifyOrgSwitchRun(raw: OrgSwitchRawCapture): OrgSwitchRunMetrics {
  const startupMatches = raw.apiCalls.filter(
    (c) => c.method === 'GET' && c.path === '/api/v1/orgs/{org}/startup',
  )
  const firstStartup = startupMatches[0]
  const firstOrgRead = raw.apiCalls.find(
    (c) => c.method === 'GET' && c.path === '/api/v1/orgs/{org}/me',
  )
  const orgReadEndMs = firstOrgRead ? Number((firstOrgRead.start + firstOrgRead.duration).toFixed(2)) : null
  const startupStartMs = firstStartup ? Number(firstStartup.start.toFixed(2)) : null
  const startupStartsBeforeOrgReadEnd = Boolean(
    firstStartup &&
      firstOrgRead &&
      firstStartup.start < firstOrgRead.start + firstOrgRead.duration,
  )

  let invalidReason: string | null = raw.failureReason ?? null
  if (!invalidReason) {
    if (!raw.targetChannelIsOrgB) invalidReason = 'target_org_mismatch'
    else if (raw.timelineVisibleMs === null) invalidReason = 'missing_timeline_visible'
    else if (raw.timelinePaintedMs === null) invalidReason = 'missing_timeline_painted'
    else if (raw.firstNamedRowMs === null) invalidReason = 'missing_first_named_row'
  }

  return {
    run: raw.run,
    valid: invalidReason === null,
    invalidReason,
    targetChannelIsOrgB: raw.targetChannelIsOrgB,
    timelineVisibleMs: raw.timelineVisibleMs,
    timelinePaintedMs: raw.timelinePaintedMs,
    firstNamedRowMs: raw.firstNamedRowMs,
    startupCalls: startupMatches.length,
    orgReadEndMs,
    startupStartMs,
    startupStartsBeforeOrgReadEnd,
    apiCalls: raw.apiCalls,
  }
}

export function classifySwitchBackRun(raw: SwitchBackRawCapture): SwitchBackRunMetrics {
  const expectedRowCount = raw.expectedRowCount ?? SWITCH_BACK_EXPECTED_ROWS_CAP
  const windowEnd =
    raw.firstRowMs !== null ? raw.firstRowMs + SWITCH_BACK_TIMELINE_WINDOW_MS : Number.POSITIVE_INFINITY
  const listTimelineCalls = raw.apiCalls.filter(
    (c) =>
      c.method === 'GET' &&
      c.path === '/api/v1/orgs/{org}/channels/{channel}/timeline' &&
      c.start >= 0 &&
      c.start <= windowEnd,
  ).length

  let invalidReason: string | null = raw.failureReason ?? null
  if (!invalidReason) {
    if (!raw.targetChannelMatched) invalidReason = 'target_channel_mismatch'
    else if (raw.firstRowMs === null) invalidReason = 'incomplete_page'
    else if (raw.timelinePaintedMs === null) invalidReason = 'missing_timeline_painted'
  }

  return {
    run: raw.run,
    valid: invalidReason === null,
    invalidReason,
    expectedRowCount,
    targetChannelMatched: raw.targetChannelMatched,
    firstRowMs: raw.firstRowMs,
    timelinePaintedMs: raw.timelinePaintedMs,
    skeletonSeen: raw.skeletonSeen,
    listTimelineCalls,
    wsResubscribedMs: raw.wsResubscribedMs,
    apiCalls: raw.apiCalls,
  }
}

export function classifyChannelFirstVisitRun(
  raw: ChannelFirstVisitRawCapture,
): ChannelFirstVisitRunMetrics {
  const timelineCall = raw.apiCalls.find(
    (c) =>
      c.method === 'GET' &&
      c.path === '/api/v1/orgs/{org}/channels/{channel}/timeline' &&
      c.start >= 0,
  )
  const timelineEndMs = timelineCall ? Number((timelineCall.start + timelineCall.duration).toFixed(2)) : null

  const authorCalls =
    raw.firstNamedRowMs !== null
      ? raw.apiCalls.filter(
          (c) =>
            c.method === 'POST' &&
            c.path === '/api/v1/orgs/{org}/message-authors' &&
            c.start >= 0 &&
            c.start < raw.firstNamedRowMs!,
        )
      : []
  const authorsEndMs =
    authorCalls.length > 0
      ? Number(Math.max(...authorCalls.map((c) => c.start + c.duration)).toFixed(2))
      : null

  const authorLag =
    authorsEndMs !== null && timelineEndMs !== null
      ? Number(Math.max(0, authorsEndMs - timelineEndMs).toFixed(2))
      : null

  let invalidReason: string | null = raw.failureReason ?? null
  if (!invalidReason) {
    if (!raw.targetChannelMatched) invalidReason = 'target_channel_mismatch'
    else if (raw.timelineVisibleMs === null) invalidReason = 'missing_timeline_visible'
    else if (raw.timelinePaintedMs === null) invalidReason = 'missing_timeline_painted'
    else if (raw.firstNamedRowMs === null) invalidReason = 'missing_first_named_row'
    else if (authorCalls.length === 0) invalidReason = 'authors_preloaded'
  }

  return {
    run: raw.run,
    valid: invalidReason === null,
    invalidReason,
    targetChannelMatched: raw.targetChannelMatched,
    timelineVisibleMs: raw.timelineVisibleMs,
    timelinePaintedMs: raw.timelinePaintedMs,
    firstNamedRowMs: raw.firstNamedRowMs,
    timelineEndMs,
    authorsEndMs,
    authorLag,
    apiCalls: raw.apiCalls,
  }
}

function summarizeApiCallsByPath(
  validRuns: ReadonlyArray<{ apiCalls: ReadonlyArray<ScenarioApiCall> }>,
): Record<string, ScenarioApiSummary> {
  const keys = new Set<string>()
  for (const r of validRuns) {
    for (const c of r.apiCalls) keys.add(`${c.method} ${c.path}`)
  }
  const out: Record<string, ScenarioApiSummary> = {}
  for (const key of keys) {
    const matching = validRuns.flatMap((r) => r.apiCalls.filter((c) => `${c.method} ${c.path}` === key))
    if (matching.length === 0) continue
    out[key] = {
      count: matching.length,
      start: summarizeNumbers(matching.map((m) => m.start)),
      duration: summarizeNumbers(matching.map((m) => m.duration)),
    }
  }
  return out
}

function countInvalidReasons(runs: ReadonlyArray<{ valid: boolean; invalidReason: string | null }>): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const r of runs) {
    if (r.valid) continue
    const reason = r.invalidReason ?? 'unknown'
    counts[reason] = (counts[reason] ?? 0) + 1
  }
  return counts
}

export function summarizeOrgSwitchCell(
  network: ScenarioNetworkProfile,
  runs: OrgSwitchRunMetrics[],
): OrgSwitchCellSummary {
  const valid = runs.filter((r) => r.valid)
  return {
    scenario: 'org-switch',
    network: network.label,
    rttMs: network.rttMs,
    cache: 'warm',
    runs: runs.length,
    validRuns: valid.length,
    invalidRuns: runs.length - valid.length,
    invalidReasons: countInvalidReasons(runs),
    timelineVisibleMs: summarizeOptionalNumbers(valid.map((r) => r.timelineVisibleMs)),
    timelinePaintedMs: summarizeOptionalNumbers(valid.map((r) => r.timelinePaintedMs)),
    firstNamedRowMs: summarizeOptionalNumbers(valid.map((r) => r.firstNamedRowMs)),
    startupCalls: valid.length > 0 ? summarizeNumbers(valid.map((r) => r.startupCalls)) : null,
    startupStartsBeforeOrgReadEndCount: valid.filter((r) => r.startupStartsBeforeOrgReadEnd).length,
    targetChannelIsOrgBCount: valid.filter((r) => r.targetChannelIsOrgB).length,
    apiByPath: summarizeApiCallsByPath(valid),
  }
}

const SWITCH_BACK_READINESS_FAILURE_REASONS = new Set([
  'incomplete_page',
  'missing_timeline_painted',
  'timeout_30s',
  'target_channel_mismatch',
])

export function isSwitchBackReadinessFailure(invalidReason: string | null): boolean {
  return invalidReason !== null && SWITCH_BACK_READINESS_FAILURE_REASONS.has(invalidReason)
}

export function resolveSwitchBackPostClickFailure(args: { timedOut: boolean }): 'incomplete_page' | null {
  return args.timedOut ? 'incomplete_page' : null
}

export function evaluateSwitchBackComparison(
  before: SwitchBackCellSummary,
  after: SwitchBackCellSummary,
): SwitchBackComparisonEligibility {
  const reasons: string[] = []
  if (!before.metEligible) {
    reasons.push(`before:${before.ineligibleReason ?? 'ineligible'}`)
  }
  if (!after.metEligible) {
    reasons.push(`after:${after.ineligibleReason ?? 'ineligible'}`)
  }
  if (
    before.expectedRowCount !== null &&
    after.expectedRowCount !== null &&
    before.expectedRowCount !== after.expectedRowCount
  ) {
    reasons.push(`expected_row_count_mismatch:${before.expectedRowCount}!=${after.expectedRowCount}`)
  }
  const metEligible = reasons.length === 0
  return {
    status: metEligible ? 'eligible' : 'INCONCLUSIVE',
    metEligible,
    reasons,
  }
}

export function summarizeSwitchBackCell(
  network: ScenarioNetworkProfile,
  runs: SwitchBackRunMetrics[],
): SwitchBackCellSummary {
  const valid = runs.filter((r) => r.valid)
  const invalidRuns = runs.length - valid.length
  const incompletePageCount = runs.filter((r) => !r.valid && r.invalidReason === 'incomplete_page').length
  const readinessFailureCount = runs.filter((r) => !r.valid && isSwitchBackReadinessFailure(r.invalidReason)).length
  const metEligible = runs.length > 0 && invalidRuns === 0
  const comparisonStatus: SwitchBackComparisonStatus = metEligible ? 'eligible' : 'INCONCLUSIVE'
  const ineligibleReason = metEligible
    ? null
    : incompletePageCount > 0
      ? 'incomplete_page'
      : readinessFailureCount > 0
        ? 'readiness_failure'
        : invalidRuns > 0
          ? 'failed_runs'
          : 'no_valid_runs'
  return {
    scenario: 'switch-back',
    network: network.label,
    rttMs: network.rttMs,
    cache: 'warm',
    runs: runs.length,
    validRuns: valid.length,
    invalidRuns,
    incompletePageCount,
    readinessFailureCount,
    metEligible,
    comparisonStatus,
    ineligibleReason,
    invalidReasons: countInvalidReasons(runs),
    expectedRowCount: runs[0]?.expectedRowCount ?? null,
    firstRowMs: summarizeOptionalNumbers(valid.map((r) => r.firstRowMs)),
    timelinePaintedMs: summarizeOptionalNumbers(valid.map((r) => r.timelinePaintedMs)),
    wsResubscribedMs: summarizeOptionalNumbers(valid.map((r) => r.wsResubscribedMs)),
    listTimelineCalls: valid.length > 0 ? summarizeNumbers(valid.map((r) => r.listTimelineCalls)) : null,
    skeletonSeenCount: valid.filter((r) => r.skeletonSeen).length,
    targetChannelMatchedCount: valid.filter((r) => r.targetChannelMatched).length,
    apiByPath: summarizeApiCallsByPath(valid),
  }
}

export function summarizeChannelFirstVisitCell(
  network: ScenarioNetworkProfile,
  runs: ChannelFirstVisitRunMetrics[],
): ChannelFirstVisitCellSummary {
  const valid = runs.filter((r) => r.valid)
  const authorLag = summarizeOptionalNumbers(valid.map((r) => r.authorLag))
  return {
    scenario: 'channel-first-visit',
    network: network.label,
    rttMs: network.rttMs,
    cache: 'warm',
    runs: runs.length,
    validRuns: valid.length,
    invalidRuns: runs.length - valid.length,
    invalidReasons: countInvalidReasons(runs),
    timelineVisibleMs: summarizeOptionalNumbers(valid.map((r) => r.timelineVisibleMs)),
    timelinePaintedMs: summarizeOptionalNumbers(valid.map((r) => r.timelinePaintedMs)),
    firstNamedRowMs: summarizeOptionalNumbers(valid.map((r) => r.firstNamedRowMs)),
    timelineEndMs: summarizeOptionalNumbers(valid.map((r) => r.timelineEndMs)),
    authorsEndMs: summarizeOptionalNumbers(valid.map((r) => r.authorsEndMs)),
    authorLag,
    authorLagP90: authorLag?.p90 ?? null,
    targetChannelMatchedCount: valid.filter((r) => r.targetChannelMatched).length,
    apiByPath: summarizeApiCallsByPath(valid),
  }
}

export async function extractPhaseMetricsInPage(args: {
  settleTimeoutMs: number
}): Promise<PhaseMetricsSnapshot> {
  type RawPhaseApiCall = {
    method: string
    path: string
    start: number
    end: number | null
    status: number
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

  const trackedCalls = s.apiCalls.slice(s.phaseApiStartIndex)
  if (args.settleTimeoutMs > 0 && trackedCalls.some((c) => c.end === null)) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(trackedCalls.map((c) => c.done)),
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
      path: c.path,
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
  installProbe: (args: { expectedOrg: string; expectedChannel: string }) => void
}): Promise<ChannelFirstVisitRunMetrics> {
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
        })
        btn.click()
        return { ok: true as const }
      },
      { orgA: ORG_A_ID, targetChannelId: CHANNEL_FIRST_VISIT_ID },
    )

    if (!clickedTarget.ok) {
      return classifyChannelFirstVisitRun({
        run: options.runNumber,
        targetChannelMatched: false,
        timelineVisibleMs: null,
        timelinePaintedMs: null,
        firstNamedRowMs: null,
        apiCalls: [],
        failureReason: clickedTarget.reason,
      })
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
    return classifyChannelFirstVisitRun({
      run: options.runNumber,
      targetChannelMatched: snapshot.pathname === expectedTargetPath,
      timelineVisibleMs: snapshot.timelineVisibleMs,
      timelinePaintedMs: snapshot.timelinePaintedMs,
      firstNamedRowMs: snapshot.firstNamedRowMs,
      apiCalls: snapshot.apiCalls,
      failureReason,
    })
  } catch {
    return classifyChannelFirstVisitRun({
      run: options.runNumber,
      targetChannelMatched: false,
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
