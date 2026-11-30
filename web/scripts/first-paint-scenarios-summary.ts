// Pure classification and summarization for first-paint perceived-speed scenarios (#1184, #1183, #1181).
import {
  summarizeNumbers,
  summarizeOptionalNumbers,
  type NetworkProfileLabel,
  type PercentileSummary,
} from './first-paint-summary.ts'
import { classifyFirstPageCalls, type CancelledFirstPageCall, type FirstPageCall } from './first-paint-intent.ts'

export const accessSwitchBackScenarios = ['switch-back-confirmed', 'switch-back-unconfirmed', 'switch-back-revoked'] as const
export type AccessSwitchBackScenario = typeof accessSwitchBackScenarios[number]
export type FirstVisitScenario = 'channel-first-visit' | 'topic-first-open'
export type FirstPaintScenario = 'load' | 'org-switch' | 'switch-back' | FirstVisitScenario | AccessSwitchBackScenario

export function isAccessSwitchBackScenario(value: string): value is AccessSwitchBackScenario {
  return accessSwitchBackScenarios.some((scenario) => scenario === value)
}

export const ORG_A_ID = '00000000-0000-4000-8000-00000000000a'
export const ORG_B_ID = '00000000-0000-4000-8000-00000000000b'
// md5('chan-a-1')::uuid from load/hot-plans/seed.sql (100,000 Messages, 2,000 Topics)
export const HOT_CHANNEL_ID = '386df2c5-c664-ee3d-2a08-b1c9f0a0275c'
// md5('chan-a-2')::uuid from load/hot-plans/seed.sql (public, 2,000 Messages)
export const SWITCH_BACK_CHANNEL_2_ID = 'c8f95850-2ba5-55c4-7f59-c8f571eb9791'
// md5('chan-a-51')::uuid from load/hot-plans/channel-first-visit.sql (public, 200 Messages from 20 deactivated Members)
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
  if (trimmed === 'org-switch' || trimmed === 'switch-back' || trimmed === 'channel-first-visit' || trimmed === 'topic-first-open' ||
      isAccessSwitchBackScenario(trimmed)) return trimmed
  throw new Error(
    `Invalid FIRST_PAINT_SCENARIO value "${trimmed}"; expected one of: load, org-switch, switch-back, channel-first-visit, topic-first-open, ${accessSwitchBackScenarios.join(', ')}.`,
  )
}

export function parseRequireAuthorLookup(raw: string | undefined): boolean {
  const trimmed = raw?.trim().toLowerCase()
  if (!trimmed || trimmed === '1' || trimmed === 'true') return true
  if (trimmed === '0' || trimmed === 'false') return false
  throw new Error(
    `Invalid FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP value "${raw?.trim()}"; expected one of: 1, true, 0, false.`,
  )
}

export type ScenarioDatasetTargets =
  | Record<string, never>
  | {
      startingOrganizationId: string
      startingChannelId: string
      targetOrganizationId: string
      targetChannelId: string | null
      intermediateChannelId?: string
    }

export function buildScenarioDataset<T extends Record<string, unknown>>(
  scenario: FirstPaintScenario,
  baseDataset: T,
  switchBackChannelId = HOT_CHANNEL_ID,
): T & ScenarioDatasetTargets {
  if (scenario === 'load') return baseDataset as T & ScenarioDatasetTargets
  if (scenario === 'org-switch') {
    return {
      ...baseDataset,
      startingOrganizationId: ORG_A_ID,
      startingChannelId: HOT_CHANNEL_ID,
      targetOrganizationId: ORG_B_ID,
      targetChannelId: null,
    }
  }
  if (scenario === 'switch-back' || isAccessSwitchBackScenario(scenario)) {
    return {
      ...baseDataset,
      startingOrganizationId: ORG_A_ID,
      startingChannelId: switchBackChannelId,
      intermediateChannelId: SWITCH_BACK_CHANNEL_2_ID,
      targetOrganizationId: ORG_A_ID,
      targetChannelId: switchBackChannelId,
    }
  }
  return {
    ...baseDataset,
    startingOrganizationId: ORG_A_ID,
    startingChannelId: HOT_CHANNEL_ID,
    targetOrganizationId: ORG_A_ID,
    targetChannelId: scenario === 'topic-first-open' ? HOT_CHANNEL_ID : CHANNEL_FIRST_VISIT_ID,
  }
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
  firstPageCalls?: FirstPageCall[]
  cancelledFirstPageCalls?: CancelledFirstPageCall[]
}

export type ScenarioComparisonStatus = 'eligible' | 'INCONCLUSIVE'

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
  metEligible: boolean
  comparisonStatus: ScenarioComparisonStatus
  ineligibleReason: string | null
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

export type SwitchBackComparisonStatus = ScenarioComparisonStatus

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
  firstPageCalls?: FirstPageCall[]
  targetTopicId?: string
}

export type ChannelFirstVisitOptions = {
  requireAuthorLookup?: boolean
  intentDelayMs?: number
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
  intentPrefetch?: ReturnType<typeof classifyFirstPageCalls>
  targetTopicId?: string
}

export type ChannelFirstVisitCellSummary = {
  scenario: FirstVisitScenario
  network: NetworkProfileLabel
  rttMs: number | null
  cache: 'warm'
  runs: number
  validRuns: number
  invalidRuns: number
  metEligible: boolean
  comparisonStatus: ScenarioComparisonStatus
  ineligibleReason: string | null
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
  intentPrefetch?: { hits: number; misses: number; extraRequestsPerSelection: number[] }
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
  options: ChannelFirstVisitOptions = {},
): ChannelFirstVisitRunMetrics {
  const requireAuthorLookup = options.requireAuthorLookup ?? true
  const timelineCall = raw.apiCalls.find(
    (c) =>
      c.method === 'GET' &&
      c.path === '/api/v1/orgs/{org}/channels/{channel}/timeline' &&
      c.start >= 0,
  )
  const firstPage = raw.firstPageCalls && classifyFirstPageCalls(raw.firstPageCalls)
  const timelineEndMs = firstPage ? firstPage.endMs : timelineCall ? Number((timelineCall.start + timelineCall.duration).toFixed(2)) : null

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
      : !requireAuthorLookup && raw.firstNamedRowMs !== null && timelineEndMs !== null
        ? 0
        : null

  let invalidReason: string | null = raw.failureReason ?? null
  if (!invalidReason) {
    if (!raw.targetChannelMatched) invalidReason = 'target_channel_mismatch'
    else if (raw.timelineVisibleMs === null) invalidReason = 'missing_timeline_visible'
    else if (raw.timelinePaintedMs === null) invalidReason = 'missing_timeline_painted'
    else if (raw.firstNamedRowMs === null) invalidReason = 'missing_first_named_row'
    else if (requireAuthorLookup && authorCalls.length === 0) invalidReason = 'authors_preloaded'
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
    ...(raw.targetTopicId === undefined ? {} : { targetTopicId: raw.targetTopicId }),
    ...(options.intentDelayMs && firstPage ? { intentPrefetch: firstPage } : {}),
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
  const invalidRuns = runs.length - valid.length
  const metEligible = runs.length > 0 && invalidRuns === 0
  const comparisonStatus: ScenarioComparisonStatus = metEligible ? 'eligible' : 'INCONCLUSIVE'
  const ineligibleReason = metEligible ? null : invalidRuns > 0 ? 'failed_runs' : 'no_valid_runs'
  return {
    scenario: 'org-switch',
    network: network.label,
    rttMs: network.rttMs,
    cache: 'warm',
    runs: runs.length,
    validRuns: valid.length,
    invalidRuns,
    metEligible,
    comparisonStatus,
    ineligibleReason,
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

export type AccessSwitchBackRunMetrics = SwitchBackRunMetrics & {
  refreshWaitMs: number | null
  rowPainted: boolean
  rowPaintedBeforeSubscribed: boolean
  unavailableShown: boolean
  targetFrames: number
  exposureObserved: boolean
}

export function summarizeAccessSwitchBackCell(
  scenario: AccessSwitchBackScenario,
  network: ScenarioNetworkProfile,
  runs: AccessSwitchBackRunMetrics[],
) {
  const valid = runs.filter((run) => run.valid)
  const exposureObserved = runs.some((run) => run.exposureObserved)
  const metEligible = runs.length > 0 && valid.length === runs.length && !exposureObserved
  return {
    scenario,
    network: network.label,
    rttMs: network.rttMs,
    cache: 'warm' as const,
    runs: runs.length,
    validRuns: valid.length,
    invalidRuns: runs.length - valid.length,
    invalidReasons: countInvalidReasons(runs),
    expectedRowCount: runs[0]?.expectedRowCount ?? null,
    metEligible,
    comparisonStatus: exposureObserved ? 'Not MET' : metEligible ? 'eligible' : 'INCONCLUSIVE',
    exposureObserved,
    exposedRuns: runs.filter((run) => run.exposureObserved).length,
    skeletonSeenCount: runs.filter((run) => run.skeletonSeen).length,
    listTimelineCalls: runs.length > 0 ? summarizeNumbers(runs.map((run) => run.listTimelineCalls)) : null,
    listTimelineRunCount: runs.filter((run) => run.listTimelineCalls > 0).length,
    rowPaintedCount: runs.filter((run) => run.rowPainted).length,
    rowPaintedBeforeSubscribedCount: runs.filter((run) => run.rowPaintedBeforeSubscribed).length,
    unavailableShownCount: runs.filter((run) => run.unavailableShown).length,
    firstRowMs: summarizeOptionalNumbers(valid.map((run) => run.firstRowMs)),
    timelinePaintedMs: summarizeOptionalNumbers(valid.map((run) => run.timelinePaintedMs)),
    wsResubscribedMs: summarizeOptionalNumbers(valid.map((run) => run.wsResubscribedMs)),
    refreshWaitMs: summarizeOptionalNumbers(valid.map((run) => run.refreshWaitMs)),
  }
}

export function summarizeChannelFirstVisitCell(
  network: ScenarioNetworkProfile,
  runs: ChannelFirstVisitRunMetrics[],
  scenario: FirstVisitScenario = 'channel-first-visit',
): ChannelFirstVisitCellSummary {
  const valid = runs.filter((r) => r.valid)
  const invalidRuns = runs.length - valid.length
  const metEligible = runs.length > 0 && invalidRuns === 0
  const comparisonStatus: ScenarioComparisonStatus = metEligible ? 'eligible' : 'INCONCLUSIVE'
  const ineligibleReason = metEligible ? null : invalidRuns > 0 ? 'failed_runs' : 'no_valid_runs'
  const authorLag = summarizeOptionalNumbers(valid.map((r) => r.authorLag))
  const intent = valid.flatMap(run => run.intentPrefetch ? [run.intentPrefetch] : [])
  const hits = intent.filter(selection => selection.hit).length
  return {
    scenario,
    network: network.label,
    rttMs: network.rttMs,
    cache: 'warm',
    runs: runs.length,
    validRuns: valid.length,
    invalidRuns,
    metEligible,
    comparisonStatus,
    ineligibleReason,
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
    ...(intent.length ? { intentPrefetch: { hits, misses: intent.length - hits,
      extraRequestsPerSelection: intent.map(selection => selection.extraRequests) } } : {}),
  }
}

export type CancelledIntentRun = {
  run: number
  valid: boolean
  invalidReason: string | null
  cancelledFirstPageCalls: CancelledFirstPageCall[] | null
  targetTopicId?: string
}

export type CancelledIntentCellSummary = ReturnType<typeof summarizeCancelledIntentCell>

export function summarizeCancelledIntentCell(
  network: ScenarioNetworkProfile,
  runs: CancelledIntentRun[],
  scenario: FirstVisitScenario,
) {
  const cancelledIntents = runs.flatMap(({ run, valid, cancelledFirstPageCalls }) => {
    if (!valid || !cancelledFirstPageCalls) return []
    const counts = { completed: 0, aborted: 0, failed: 0, pending: 0 }
    const inFlight = cancelledFirstPageCalls.filter(call => call.inFlightAtCancel)
    for (const { outcome } of cancelledFirstPageCalls) counts[outcome]++
    return [{
      run,
      requestsStarted: cancelledFirstPageCalls.length,
      ...counts,
      inFlightAtCancel: inFlight.length,
      abortedInFlight: inFlight.filter(call => call.outcome === 'aborted').length,
      // Without a selection, the first-page request baseline is zero.
      extraRequests: cancelledFirstPageCalls.length,
    }]
  })
  return {
    scenario,
    network: network.label,
    rttMs: network.rttMs,
    cache: 'warm' as const,
    runs: runs.length,
    validRuns: cancelledIntents.length,
    invalidRuns: runs.length - cancelledIntents.length,
    invalidReasons: countInvalidReasons(runs),
    cancelledIntents,
  }
}
