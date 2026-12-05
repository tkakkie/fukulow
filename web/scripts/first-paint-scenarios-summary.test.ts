import { describe, expect, it } from 'vitest'
import { prefetchCell } from '../../load/first-paint-prefetch-config.ts'
import { parseNetworkProfiles } from './first-paint.ts'
import {
  CHANNEL_FIRST_VISIT_ID,
  HOT_CHANNEL_ID,
  ORG_A_ID,
  ORG_B_ID,
  ORG_B_MEMBER_SETUP_SQL,
  SWITCH_BACK_CHANNEL_2_ID,
  buildScenarioDataset,
  classifyChannelFirstVisitRun,
  classifyOrgSwitchRun,
  classifySwitchBackRun,
  evaluateSwitchBackComparison,
  isOrgBChannelPathname,
  parseRequireAuthorLookup,
  parseScenario,
  resolveRequireAuthorLookup,
  summarizeChannelFirstVisitCell,
  summarizeOrgSwitchCell,
  summarizeSwitchBackCell,
  type ChannelFirstVisitRunMetrics,
  type OrgSwitchRunMetrics,
  type SwitchBackRunMetrics,
} from './first-paint-scenarios-summary.ts'
import { md5Uuid } from './first-paint-scenarios-test-helpers.ts'

describe('resolveRequireAuthorLookup', () => {
  it.each([
    [undefined, true],
    ['false', false],
    ['0', false],
    ['true', true],
    ['1', true],
    ['', true],
  ])('resolves %j to %s outside prefetch', (raw, expected) => {
    expect(resolveRequireAuthorLookup(raw, prefetchCell({}))).toBe(expected)
  })

  describe.each(['before', 'after'])('prefetch %s arm', (arm) => {
    const prefetch = prefetchCell({ FIRST_PAINT_PREFETCH: arm })

    it.each([undefined, 'false', '0'])('resolves %j to false', (raw) => {
      expect(resolveRequireAuthorLookup(raw, prefetch)).toBe(false)
    })

    it.each(['true', '1', ''])('rejects %j', (raw) => {
      expect(() => resolveRequireAuthorLookup(raw, prefetch)).toThrow(
        new Error('FIRST_PAINT_PREFETCH requires FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP=false'),
      )
    })
  })
})

describe('first-paint perceived-speed scenario classification and summary (#1184, #1183, #1181)', () => {
  it('parses FIRST_PAINT_SCENARIO with load default and rejects unknown values clearly', () => {
    expect(parseScenario(undefined)).toBe('load')
    expect(parseScenario('')).toBe('load')
    expect(parseScenario('   ')).toBe('load')
    expect(parseScenario('load')).toBe('load')
    expect(parseScenario('org-switch')).toBe('org-switch')
    expect(parseScenario(' switch-back ')).toBe('switch-back')
    expect(parseScenario(' channel-first-visit ')).toBe('channel-first-visit')

    expect(() => parseScenario('unknown-mode')).toThrow(/FIRST_PAINT_SCENARIO/)
    expect(() => parseScenario('unknown-mode')).toThrow(/load, org-switch, switch-back, channel-first-visit/)
  })

  it('defines deterministic seed IDs and valid Org B Member setup SQL', () => {
    expect(HOT_CHANNEL_ID).toBe(md5Uuid('chan-a-1'))
    expect(SWITCH_BACK_CHANNEL_2_ID).toBe(md5Uuid('chan-a-2'))
    expect(CHANNEL_FIRST_VISIT_ID).toBe(md5Uuid('chan-a-51'))

    expect(ORG_B_MEMBER_SETUP_SQL).toContain('INSERT INTO users (organization_id, id, name, role, account_id)')
    expect(ORG_B_MEMBER_SETUP_SQL).toContain(`'${ORG_B_ID}'`)
    expect(ORG_B_MEMBER_SETUP_SQL).toContain("md5('user-b-m2')::uuid")
    expect(ORG_B_MEMBER_SETUP_SQL).toContain("'Member B2'")
    expect(ORG_B_MEMBER_SETUP_SQL).toContain("'member'")
    expect(ORG_B_MEMBER_SETUP_SQL).toContain("md5('acct-a-2')::uuid")
    expect(ORG_B_MEMBER_SETUP_SQL).toContain('ON CONFLICT (organization_id, account_id) DO NOTHING')

    expect(isOrgBChannelPathname(`/o/${ORG_B_ID}/c/${md5Uuid('chan-b-1')}`)).toBe(true)
    expect(isOrgBChannelPathname(`/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)).toBe(false)
    expect(isOrgBChannelPathname(`/o/${ORG_B_ID}`)).toBe(false)
  })

  it('classifies org-switch runs including parallelism against GET /me and validity rules', () => {
    const parallelValid = classifyOrgSwitchRun({
      run: 1,
      targetChannelIsOrgB: true,
      timelineVisibleMs: 410,
      timelinePaintedMs: 425,
      firstNamedRowMs: 415,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/me', start: 5, duration: 120, status: 200 },
        { method: 'GET', path: '/api/v1/orgs/{org}/startup', start: 80, duration: 90, status: 200 },
      ],
    })
    expect(parallelValid.valid).toBe(true)
    expect(parallelValid.invalidReason).toBeNull()
    expect(parallelValid.startupCalls).toBe(1)
    expect(parallelValid.orgReadEndMs).toBe(125)
    expect(parallelValid.startupStartMs).toBe(80)
    expect(parallelValid.startupStartsBeforeOrgReadEnd).toBe(true)

    const baselineNoStartup = classifyOrgSwitchRun({
      run: 2,
      targetChannelIsOrgB: true,
      timelineVisibleMs: 650,
      timelinePaintedMs: 665,
      firstNamedRowMs: 655,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/me', start: 4, duration: 150, status: 200 },
        { method: 'GET', path: '/api/v1/orgs/{org}/channels', start: 160, duration: 140, status: 200 },
      ],
    })
    expect(baselineNoStartup.valid).toBe(true)
    expect(baselineNoStartup.startupCalls).toBe(0)
    expect(baselineNoStartup.orgReadEndMs).toBe(154)
    expect(baselineNoStartup.startupStartMs).toBeNull()
    expect(baselineNoStartup.startupStartsBeforeOrgReadEnd).toBe(false)

    const sequentialStartupAfterOrgRead = classifyOrgSwitchRun({
      run: 3,
      targetChannelIsOrgB: true,
      timelineVisibleMs: 500,
      timelinePaintedMs: 515,
      firstNamedRowMs: 505,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/me', start: 10, duration: 100, status: 200 },
        { method: 'GET', path: '/api/v1/orgs/{org}/startup', start: 115, duration: 80, status: 200 },
      ],
    })
    expect(sequentialStartupAfterOrgRead.orgReadEndMs).toBe(110)
    expect(sequentialStartupAfterOrgRead.startupStartMs).toBe(115)
    expect(sequentialStartupAfterOrgRead.startupStartsBeforeOrgReadEnd).toBe(false)

    expect(
      classifyOrgSwitchRun({
        run: 4,
        targetChannelIsOrgB: false,
        timelineVisibleMs: 100,
        timelinePaintedMs: 110,
        firstNamedRowMs: 105,
        apiCalls: [],
      }),
    ).toMatchObject({ valid: false, invalidReason: 'target_org_mismatch' })

    expect(
      classifyOrgSwitchRun({
        run: 5,
        targetChannelIsOrgB: true,
        timelineVisibleMs: 100,
        timelinePaintedMs: 110,
        firstNamedRowMs: null,
        apiCalls: [],
      }),
    ).toMatchObject({ valid: false, invalidReason: 'missing_first_named_row' })

    expect(
      classifyOrgSwitchRun({
        run: 6,
        targetChannelIsOrgB: true,
        timelineVisibleMs: null,
        timelinePaintedMs: null,
        firstNamedRowMs: null,
        apiCalls: [],
        failureReason: 'timeout_30s',
      }),
    ).toMatchObject({ valid: false, invalidReason: 'timeout_30s' })
  })

  it('classifies switch-back runs including timeline call window and validity rules', () => {
    const valid = classifySwitchBackRun({
      run: 1,
      targetChannelMatched: true,
      firstRowMs: 18,
      timelinePaintedMs: 32,
      skeletonSeen: false,
      wsResubscribedMs: null,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 12, duration: 90, status: 200 },
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 2018, duration: 80, status: 200 },
        // Outside [0, firstRowMs + 2000] -> excluded
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 2019, duration: 80, status: 200 },
        { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 50, duration: 40, status: 200 },
      ],
    })
    expect(valid.valid).toBe(true)
    expect(valid.invalidReason).toBeNull()
    expect(valid.listTimelineCalls).toBe(2)

    expect(
      classifySwitchBackRun({
        run: 2,
        targetChannelMatched: false,
        firstRowMs: 20,
        timelinePaintedMs: 35,
        skeletonSeen: true,
        wsResubscribedMs: 90,
        apiCalls: [],
      }),
    ).toMatchObject({ valid: false, invalidReason: 'target_channel_mismatch' })

    expect(
      classifySwitchBackRun({
        run: 3,
        expectedRowCount: 50,
        targetChannelMatched: true,
        firstRowMs: null,
        timelinePaintedMs: null,
        skeletonSeen: true,
        wsResubscribedMs: null,
        apiCalls: [],
      }),
    ).toMatchObject({ valid: false, invalidReason: 'incomplete_page', expectedRowCount: 50 })

    expect(
      classifySwitchBackRun({
        run: 4,
        expectedRowCount: 12,
        targetChannelMatched: true,
        firstRowMs: null,
        timelinePaintedMs: null,
        skeletonSeen: false,
        wsResubscribedMs: null,
        apiCalls: [],
        failureReason: 'incomplete_page',
      }),
    ).toMatchObject({ valid: false, invalidReason: 'incomplete_page', expectedRowCount: 12 })
  })

  it('classifies channel-first-visit runs including authorLag and validity rules', () => {
    const lagged = classifyChannelFirstVisitRun({
      run: 1,
      targetChannelMatched: true,
      timelineVisibleMs: 120,
      timelinePaintedMs: 132,
      firstNamedRowMs: 245,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 10, duration: 100, status: 200 },
        { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 115, duration: 80, status: 200 },
        { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 130, duration: 110, status: 200 },
        // Started after firstNamedRowMs -> must be excluded from authorsEndMs.
        { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 260, duration: 500, status: 200 },
      ],
    })
    expect(lagged.valid).toBe(true)
    expect(lagged.invalidReason).toBeNull()
    expect(lagged.timelineEndMs).toBe(110)
    expect(lagged.authorsEndMs).toBe(240)
    expect(lagged.authorLag).toBe(130)

    const preloaded = classifyChannelFirstVisitRun({
      run: 2,
      targetChannelMatched: true,
      timelineVisibleMs: 105,
      timelinePaintedMs: 115,
      firstNamedRowMs: 105,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 8, duration: 92, status: 200 },
      ],
    })
    expect(preloaded.valid).toBe(false)
    expect(preloaded.invalidReason).toBe('authors_preloaded')
    expect(preloaded.timelineEndMs).toBe(100)
    expect(preloaded.authorsEndMs).toBeNull()
    expect(preloaded.authorLag).toBeNull()

    const authorsOnlyAfterFirstNamedRow = classifyChannelFirstVisitRun({
      run: 20,
      targetChannelMatched: true,
      timelineVisibleMs: 105,
      timelinePaintedMs: 115,
      firstNamedRowMs: 105,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 8, duration: 92, status: 200 },
        { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 105, duration: 50, status: 200 },
      ],
    })
    expect(authorsOnlyAfterFirstNamedRow.valid).toBe(false)
    expect(authorsOnlyAfterFirstNamedRow.invalidReason).toBe('authors_preloaded')
    expect(authorsOnlyAfterFirstNamedRow.authorsEndMs).toBeNull()
    expect(authorsOnlyAfterFirstNamedRow.authorLag).toBeNull()

    const authorsFinishedBeforeTimeline = classifyChannelFirstVisitRun({
      run: 3,
      targetChannelMatched: true,
      timelineVisibleMs: 140,
      timelinePaintedMs: 150,
      firstNamedRowMs: 140,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 10, duration: 120, status: 200 },
        { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 12, duration: 50, status: 200 },
      ],
    })
    expect(authorsFinishedBeforeTimeline.valid).toBe(true)
    expect(authorsFinishedBeforeTimeline.invalidReason).toBeNull()
    expect(authorsFinishedBeforeTimeline.authorsEndMs).toBe(62)
    expect(authorsFinishedBeforeTimeline.authorLag).toBe(0)

    expect(
      classifyChannelFirstVisitRun({
        run: 4,
        targetChannelMatched: false,
        timelineVisibleMs: 100,
        timelinePaintedMs: 110,
        firstNamedRowMs: 120,
        apiCalls: [],
      }),
    ).toMatchObject({ valid: false, invalidReason: 'target_channel_mismatch' })

    expect(
      classifyChannelFirstVisitRun({
        run: 5,
        targetChannelMatched: true,
        timelineVisibleMs: 100,
        timelinePaintedMs: 110,
        firstNamedRowMs: null,
        apiCalls: [],
        failureReason: 'timeout_30s',
      }),
    ).toMatchObject({ valid: false, invalidReason: 'timeout_30s' })
  })

  it('supports requireAuthorLookup option (default true rejects zero lookups; false accepts inline sender identities with authorLag=0)', () => {
    expect(parseRequireAuthorLookup(undefined)).toBe(true)
    expect(parseRequireAuthorLookup('')).toBe(true)
    expect(parseRequireAuthorLookup('true')).toBe(true)
    expect(parseRequireAuthorLookup('1')).toBe(true)
    expect(parseRequireAuthorLookup('false')).toBe(false)
    expect(parseRequireAuthorLookup('0')).toBe(false)
    expect(() => parseRequireAuthorLookup('maybe')).toThrow(/FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP/)

    const noLookupCapture = {
      run: 1,
      targetChannelMatched: true,
      timelineVisibleMs: 105,
      timelinePaintedMs: 115,
      firstNamedRowMs: 105,
      apiCalls: [
        { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 8, duration: 92, status: 200 },
      ],
    }

    // Explicit requireAuthorLookup: true matches default behavior.
    const strict = classifyChannelFirstVisitRun(noLookupCapture, { requireAuthorLookup: true })
    expect(strict.valid).toBe(false)
    expect(strict.invalidReason).toBe('authors_preloaded')
    expect(strict.authorsEndMs).toBeNull()
    expect(strict.authorLag).toBeNull()

    // Opting out (e.g. #1255 inline sender identities) accepts zero lookups with authorLag = 0.
    const inline = classifyChannelFirstVisitRun(noLookupCapture, { requireAuthorLookup: false })
    expect(inline.valid).toBe(true)
    expect(inline.invalidReason).toBeNull()
    expect(inline.timelineEndMs).toBe(100)
    expect(inline.authorsEndMs).toBeNull()
    expect(inline.authorLag).toBe(0)

    // Opting out still computes positive authorLag when POST /message-authors does occur before firstNamedRowMs.
    const stillLagged = classifyChannelFirstVisitRun(
      {
        run: 2,
        targetChannelMatched: true,
        timelineVisibleMs: 120,
        timelinePaintedMs: 130,
        firstNamedRowMs: 245,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 10, duration: 100, status: 200 },
          { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 115, duration: 85, status: 200 },
        ],
      },
      { requireAuthorLookup: false },
    )
    expect(stillLagged.valid).toBe(true)
    expect(stillLagged.authorsEndMs).toBe(200)
    expect(stillLagged.authorLag).toBe(90)

    // Opting out still enforces other validity checks (e.g. missing_first_named_row).
    const missingName = classifyChannelFirstVisitRun(
      {
        ...noLookupCapture,
        firstNamedRowMs: null,
      },
      { requireAuthorLookup: false },
    )
    expect(missingName.valid).toBe(false)
    expect(missingName.invalidReason).toBe('missing_first_named_row')
    expect(missingName.authorLag).toBeNull()
  })

  it('summarizes org-switch and switch-back cells with p50/p95 over valid runs only and boolean counts', () => {
    const [rtt80] = parseNetworkProfiles('80')

    const orgRuns: OrgSwitchRunMetrics[] = [
      classifyOrgSwitchRun({
        run: 1,
        targetChannelIsOrgB: true,
        timelineVisibleMs: 200,
        timelinePaintedMs: 215,
        firstNamedRowMs: 205,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/me', start: 4, duration: 110, status: 200 },
          { method: 'GET', path: '/api/v1/orgs/{org}/startup', start: 80, duration: 150, status: 200 },
        ],
      }),
      classifyOrgSwitchRun({
        run: 2,
        targetChannelIsOrgB: true,
        timelineVisibleMs: 400,
        timelinePaintedMs: 420,
        firstNamedRowMs: 410,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/me', start: 5, duration: 180, status: 200 },
        ],
      }),
      // Invalid run with huge outlier must NOT enter p50/p95 or boolean counts.
      classifyOrgSwitchRun({
        run: 3,
        targetChannelIsOrgB: true,
        timelineVisibleMs: 29_000,
        timelinePaintedMs: 29_500,
        firstNamedRowMs: null,
        apiCalls: [],
        failureReason: 'timeout_30s',
      }),
    ]
    const orgSummary = summarizeOrgSwitchCell(rtt80, orgRuns)
    expect(orgSummary.scenario).toBe('org-switch')
    expect(orgSummary.network).toBe('rtt-80ms')
    expect(orgSummary.rttMs).toBe(80)
    expect(orgSummary.runs).toBe(3)
    expect(orgSummary.validRuns).toBe(2)
    expect(orgSummary.invalidRuns).toBe(1)
    expect(orgSummary.metEligible).toBe(false)
    expect(orgSummary.comparisonStatus).toBe('INCONCLUSIVE')
    expect(orgSummary.ineligibleReason).toBe('failed_runs')
    expect(orgSummary.invalidReasons).toEqual({ timeout_30s: 1 })
    expect(orgSummary.timelineVisibleMs).toEqual({ p50: 200, p90: 400, p95: 400, max: 400 })
    expect(orgSummary.timelinePaintedMs).toEqual({ p50: 215, p90: 420, p95: 420, max: 420 })
    expect(orgSummary.firstNamedRowMs).toEqual({ p50: 205, p90: 410, p95: 410, max: 410 })
    expect(orgSummary.startupCalls).toEqual({ p50: 0, p90: 1, p95: 1, max: 1 })
    expect(orgSummary.startupStartsBeforeOrgReadEndCount).toBe(1)
    expect(orgSummary.targetChannelIsOrgBCount).toBe(2)
    expect(orgSummary.apiByPath['GET /api/v1/orgs/{org}/me']?.count).toBe(2)

    const sbRuns: SwitchBackRunMetrics[] = [
      classifySwitchBackRun({
        run: 1,
        targetChannelMatched: true,
        firstRowMs: 12,
        timelinePaintedMs: 24,
        skeletonSeen: false,
        wsResubscribedMs: 95,
        apiCalls: [],
      }),
      classifySwitchBackRun({
        run: 2,
        targetChannelMatched: true,
        firstRowMs: 180,
        timelinePaintedMs: 195,
        skeletonSeen: true,
        wsResubscribedMs: null,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 10, duration: 150, status: 200 },
        ],
      }),
      classifySwitchBackRun({
        run: 3,
        targetChannelMatched: false,
        firstRowMs: 9_999,
        timelinePaintedMs: 10_000,
        skeletonSeen: true,
        wsResubscribedMs: 5_000,
        apiCalls: [],
      }),
    ]
    const sbSummary = summarizeSwitchBackCell(rtt80, sbRuns)
    expect(sbSummary.runs).toBe(3)
    expect(sbSummary.validRuns).toBe(2)
    expect(sbSummary.invalidRuns).toBe(1)
    expect(sbSummary.invalidReasons).toEqual({ target_channel_mismatch: 1 })
    expect(sbSummary.firstRowMs).toEqual({ p50: 12, p90: 180, p95: 180, max: 180 })
    expect(sbSummary.wsResubscribedMs).toEqual({ p50: 95, p90: 95, p95: 95, max: 95 })
    expect(sbSummary.listTimelineCalls).toEqual({ p50: 0, p90: 1, p95: 1, max: 1 })
    expect(sbSummary.skeletonSeenCount).toBe(1)
    expect(sbSummary.targetChannelMatchedCount).toBe(2)

    // 0 valid runs -> null percentiles, zero boolean counts.
    const allInvalid = summarizeSwitchBackCell(rtt80, [sbRuns[2]])
    expect(allInvalid.validRuns).toBe(0)
    expect(allInvalid.invalidRuns).toBe(1)
    expect(allInvalid.firstRowMs).toBeNull()
    expect(allInvalid.listTimelineCalls).toBeNull()
    expect(allInvalid.skeletonSeenCount).toBe(0)

    const cfvRuns: ChannelFirstVisitRunMetrics[] = [
      classifyChannelFirstVisitRun({
        run: 1,
        targetChannelMatched: true,
        timelineVisibleMs: 110,
        timelinePaintedMs: 120,
        firstNamedRowMs: 210,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 5, duration: 95, status: 200 },
          { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 105, duration: 95, status: 200 },
        ],
      }),
      classifyChannelFirstVisitRun({
        run: 2,
        targetChannelMatched: true,
        timelineVisibleMs: 130,
        timelinePaintedMs: 140,
        firstNamedRowMs: 130,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 10, duration: 110, status: 200 },
          { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 20, duration: 100, status: 200 },
        ],
      }),
      classifyChannelFirstVisitRun({
        run: 3,
        targetChannelMatched: false,
        timelineVisibleMs: 9_999,
        timelinePaintedMs: 10_000,
        firstNamedRowMs: 15_000,
        apiCalls: [],
      }),
      classifyChannelFirstVisitRun({
        run: 4,
        targetChannelMatched: true,
        timelineVisibleMs: 90,
        timelinePaintedMs: 100,
        firstNamedRowMs: 90,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 5, duration: 80, status: 200 },
        ],
      }),
    ]
    const cfvSummary = summarizeChannelFirstVisitCell(rtt80, cfvRuns)
    expect(cfvSummary.scenario).toBe('channel-first-visit')
    expect(cfvSummary.runs).toBe(4)
    expect(cfvSummary.validRuns).toBe(2)
    expect(cfvSummary.invalidRuns).toBe(2)
    expect(cfvSummary.metEligible).toBe(false)
    expect(cfvSummary.comparisonStatus).toBe('INCONCLUSIVE')
    expect(cfvSummary.ineligibleReason).toBe('failed_runs')
    expect(cfvSummary.invalidReasons).toEqual({ target_channel_mismatch: 1, authors_preloaded: 1 })
    expect(cfvSummary.timelineEndMs).toEqual({ p50: 100, p90: 120, p95: 120, max: 120 })
    expect(cfvSummary.authorsEndMs).toEqual({ p50: 120, p90: 200, p95: 200, max: 200 })
    expect(cfvSummary.authorLag).toEqual({ p50: 0, p90: 100, p95: 100, max: 100 })
    expect(cfvSummary.authorLagP90).toBe(100)
    expect(cfvSummary.targetChannelMatchedCount).toBe(2)

    const cfvAllInvalid = summarizeChannelFirstVisitCell(rtt80, [cfvRuns[2], cfvRuns[3]])
    expect(cfvAllInvalid.validRuns).toBe(0)
    expect(cfvAllInvalid.metEligible).toBe(false)
    expect(cfvAllInvalid.comparisonStatus).toBe('INCONCLUSIVE')
    expect(cfvAllInvalid.ineligibleReason).toBe('failed_runs')
    expect(cfvAllInvalid.invalidReasons).toEqual({ target_channel_mismatch: 1, authors_preloaded: 1 })
    expect(cfvAllInvalid.authorLag).toBeNull()
    expect(cfvAllInvalid.authorLagP90).toBeNull()
  })

  it('sets metEligible, comparisonStatus, and ineligibleReason on org-switch and channel-first-visit cells for eligible, failed, and empty cells', () => {
    const [rtt80] = parseNetworkProfiles('80')

    const cleanOrg = summarizeOrgSwitchCell(rtt80, [
      classifyOrgSwitchRun({
        run: 1,
        targetChannelIsOrgB: true,
        timelineVisibleMs: 200,
        timelinePaintedMs: 210,
        firstNamedRowMs: 205,
        apiCalls: [],
      }),
    ])
    expect(cleanOrg.metEligible).toBe(true)
    expect(cleanOrg.comparisonStatus).toBe('eligible')
    expect(cleanOrg.ineligibleReason).toBeNull()

    const emptyOrg = summarizeOrgSwitchCell(rtt80, [])
    expect(emptyOrg.metEligible).toBe(false)
    expect(emptyOrg.comparisonStatus).toBe('INCONCLUSIVE')
    expect(emptyOrg.ineligibleReason).toBe('no_valid_runs')

    const cleanCfv = summarizeChannelFirstVisitCell(rtt80, [
      classifyChannelFirstVisitRun({
        run: 1,
        targetChannelMatched: true,
        timelineVisibleMs: 110,
        timelinePaintedMs: 120,
        firstNamedRowMs: 210,
        apiCalls: [
          { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 5, duration: 95, status: 200 },
          { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 105, duration: 95, status: 200 },
        ],
      }),
    ])
    expect(cleanCfv.metEligible).toBe(true)
    expect(cleanCfv.comparisonStatus).toBe('eligible')
    expect(cleanCfv.ineligibleReason).toBeNull()

    const emptyCfv = summarizeChannelFirstVisitCell(rtt80, [])
    expect(emptyCfv.metEligible).toBe(false)
    expect(emptyCfv.comparisonStatus).toBe('INCONCLUSIVE')
    expect(emptyCfv.ineligibleReason).toBe('no_valid_runs')
  })

  it('marks switch-back cells with incomplete_page or readiness failures INCONCLUSIVE (ineligible for MET) while keeping valid-run percentiles', () => {
    const [rtt80] = parseNetworkProfiles('80')
    const oneFastNineIncomplete: SwitchBackRunMetrics[] = [
      classifySwitchBackRun({
        run: 1,
        expectedRowCount: 50,
        targetChannelMatched: true,
        firstRowMs: 14,
        timelinePaintedMs: 28,
        skeletonSeen: false,
        wsResubscribedMs: 90,
        apiCalls: [],
      }),
      ...Array.from({ length: 9 }, (_, i) =>
        classifySwitchBackRun({
          run: i + 2,
          expectedRowCount: 50,
          targetChannelMatched: true,
          firstRowMs: null,
          timelinePaintedMs: null,
          skeletonSeen: false,
          wsResubscribedMs: 85,
          apiCalls: [],
          failureReason: 'incomplete_page',
        }),
      ),
    ]
    const affected = summarizeSwitchBackCell(rtt80, oneFastNineIncomplete)
    expect(affected.runs).toBe(10)
    expect(affected.validRuns).toBe(1)
    expect(affected.invalidRuns).toBe(9)
    expect(affected.incompletePageCount).toBe(9)
    expect(affected.readinessFailureCount).toBe(9)
    expect(affected.invalidReasons).toEqual({ incomplete_page: 9 })
    expect(affected.expectedRowCount).toBe(50)
    // Valid-run percentiles are retained for diagnosis.
    expect(affected.firstRowMs).toEqual({ p50: 14, p90: 14, p95: 14, max: 14 })
    expect(affected.timelinePaintedMs).toEqual({ p50: 28, p90: 28, p95: 28, max: 28 })
    // Cell is ineligible for MET and marked INCONCLUSIVE.
    expect(affected.metEligible).toBe(false)
    expect(affected.comparisonStatus).toBe('INCONCLUSIVE')
    expect(affected.ineligibleReason).toBe('incomplete_page')

    const cleanRuns: SwitchBackRunMetrics[] = Array.from({ length: 10 }, (_, i) =>
      classifySwitchBackRun({
        run: i + 1,
        expectedRowCount: 50,
        targetChannelMatched: true,
        firstRowMs: 20 + i,
        timelinePaintedMs: 30 + i,
        skeletonSeen: false,
        wsResubscribedMs: 90,
        apiCalls: [],
      }),
    )
    const clean = summarizeSwitchBackCell(rtt80, cleanRuns)
    expect(clean.metEligible).toBe(true)
    expect(clean.comparisonStatus).toBe('eligible')
    expect(clean.ineligibleReason).toBeNull()

    // Before/after comparison is INCONCLUSIVE if either arm has any incomplete_page or readiness failure.
    expect(evaluateSwitchBackComparison(clean, affected)).toEqual({
      status: 'INCONCLUSIVE',
      metEligible: false,
      reasons: ['after:incomplete_page'],
    })
    expect(evaluateSwitchBackComparison(affected, clean)).toEqual({
      status: 'INCONCLUSIVE',
      metEligible: false,
      reasons: ['before:incomplete_page'],
    })
    expect(evaluateSwitchBackComparison(clean, clean)).toEqual({
      status: 'eligible',
      metEligible: true,
      reasons: [],
    })

    // All-incomplete cell has null percentiles and is also INCONCLUSIVE.
    const allIncomplete = summarizeSwitchBackCell(rtt80, oneFastNineIncomplete.slice(1, 3))
    expect(allIncomplete.validRuns).toBe(0)
    expect(allIncomplete.invalidRuns).toBe(2)
    expect(allIncomplete.incompletePageCount).toBe(2)
    expect(allIncomplete.metEligible).toBe(false)
    expect(allIncomplete.comparisonStatus).toBe('INCONCLUSIVE')
    expect(allIncomplete.firstRowMs).toBeNull()
    expect(allIncomplete.timelinePaintedMs).toBeNull()
  })

  it('marks switch-back cells INCONCLUSIVE (not MET-eligible) for any failed run including setup_or_navigation_error', () => {
    const [rtt80] = parseNetworkProfiles('80')
    const nineFastOneSetupError: SwitchBackRunMetrics[] = [
      ...Array.from({ length: 9 }, (_, i) =>
        classifySwitchBackRun({
          run: i + 1,
          expectedRowCount: 50,
          targetChannelMatched: true,
          firstRowMs: 40,
          timelinePaintedMs: 40,
          skeletonSeen: false,
          wsResubscribedMs: 90,
          apiCalls: [],
        }),
      ),
      classifySwitchBackRun({
        run: 10,
        expectedRowCount: 50,
        targetChannelMatched: false,
        firstRowMs: null,
        timelinePaintedMs: null,
        skeletonSeen: false,
        wsResubscribedMs: null,
        apiCalls: [],
        failureReason: 'setup_or_navigation_error',
      }),
    ]
    const cell = summarizeSwitchBackCell(rtt80, nineFastOneSetupError)
    expect(cell.runs).toBe(10)
    expect(cell.validRuns).toBe(9)
    expect(cell.invalidRuns).toBe(1)
    expect(cell.invalidReasons).toEqual({ setup_or_navigation_error: 1 })
    // Valid-run percentiles are retained for diagnosis.
    expect(cell.firstRowMs).toEqual({ p50: 40, p90: 40, p95: 40, max: 40 })
    // Any failed run makes the cell and comparison ineligible for MET.
    expect(cell.metEligible).toBe(false)
    expect(cell.comparisonStatus).toBe('INCONCLUSIVE')
    expect(cell.ineligibleReason).toBe('failed_runs')

    const cleanRuns: SwitchBackRunMetrics[] = Array.from({ length: 10 }, (_, i) =>
      classifySwitchBackRun({
        run: i + 1,
        expectedRowCount: 50,
        targetChannelMatched: true,
        firstRowMs: 100,
        timelinePaintedMs: 100,
        skeletonSeen: false,
        wsResubscribedMs: 90,
        apiCalls: [],
      }),
    )
    const clean = summarizeSwitchBackCell(rtt80, cleanRuns)
    expect(evaluateSwitchBackComparison(clean, cell)).toEqual({
      status: 'INCONCLUSIVE',
      metEligible: false,
      reasons: ['after:failed_runs'],
    })
  })

  it('includes target Organization and Channel in report dataset for non-load scenarios while leaving load unchanged', () => {
    const base = { organizationId: ORG_A_ID, openedChannelId: HOT_CHANNEL_ID }
    expect(buildScenarioDataset('load', base)).toEqual(base)
    expect(buildScenarioDataset('org-switch', base)).toEqual({
      ...base,
      startingOrganizationId: ORG_A_ID,
      startingChannelId: HOT_CHANNEL_ID,
      targetOrganizationId: ORG_B_ID,
      targetChannelId: null,
    })
    expect(buildScenarioDataset('switch-back', base)).toEqual({
      ...base,
      startingOrganizationId: ORG_A_ID,
      startingChannelId: HOT_CHANNEL_ID,
      intermediateChannelId: SWITCH_BACK_CHANNEL_2_ID,
      targetOrganizationId: ORG_A_ID,
      targetChannelId: HOT_CHANNEL_ID,
    })
    expect(buildScenarioDataset('channel-first-visit', base)).toEqual({
      ...base,
      startingOrganizationId: ORG_A_ID,
      startingChannelId: HOT_CHANNEL_ID,
      targetOrganizationId: ORG_A_ID,
      targetChannelId: CHANNEL_FIRST_VISIT_ID,
    })
  })
})
