import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { MiniDocument, MiniElement } from '../src/svelte-dom-test-helpers.ts'
import { installFirstPaintProbe, parseNetworkProfiles } from './first-paint.ts'
import {
  CHANNEL_FIRST_VISIT_ID,
  HOT_CHANNEL_ID,
  ORG_A_ID,
  ORG_B_ID,
  ORG_B_MEMBER_SETUP_SQL,
  SWITCH_BACK_CHANNEL_2_ID,
  SWITCH_BACK_EXPECTED_ROWS_CAP,
  SWITCH_BACK_FIXTURE_HELD_ROWS,
  SWITCH_BACK_FIXTURE_SOURCE,
  classifyChannelFirstVisitRun,
  classifyOrgSwitchRun,
  classifySwitchBackRun,
  computeSwitchBackExpectedRowCount,
  evaluateSwitchBackComparison,
  extractPhaseMetricsInPage,
  isOrgBChannelPathname,
  measureSwitchBackRun,
  parseScenario,
  resolveSwitchBackPostClickFailure,
  summarizeChannelFirstVisitCell,
  summarizeOrgSwitchCell,
  summarizeSwitchBackCell,
  verifySwitchBackExpectedRowCount,
  type ChannelFirstVisitRunMetrics,
  type OrgSwitchRunMetrics,
  type PhaseMetricsSnapshot,
  type SwitchBackRunMetrics,
} from './first-paint-scenarios.ts'

function md5Uuid(input: string): string {
  const h = createHash('md5').update(input).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function withScenarioProbeGlobals<T>(
  initialPathname: string,
  fn: (ctx: {
    doc: MiniDocument
    win: Record<string, unknown>
    setPathname: (p: string) => void
    triggerMutation: () => void
    emitWsMessage: (payload: string) => void
    observerCalls: Array<{ options: MutationObserverInit }>
    flushRaf: () => number
  }) => T,
  options: { deferRaf?: boolean } = {},
): T {
  const doc = new MiniDocument()
  const mutationCallbacks: Array<() => void> = []
  const observerCalls: Array<{ options: MutationObserverInit }> = []
  const rafQueue: Array<() => void> = []
  const wsListeners: Array<(ev: { data: string }) => void> = []
  class FakeMutationObserver {
    private cb: () => void
    constructor(cb: () => void) { this.cb = cb }
    observe(_target: Node, init?: MutationObserverInit) {
      observerCalls.push({ options: init ? { ...init, attributeFilter: init.attributeFilter ? [...init.attributeFilter] : undefined } : {} })
      if (!mutationCallbacks.includes(this.cb)) mutationCallbacks.push(this.cb)
    }
    disconnect() {}
  }
  class FakePerformanceObserver {
    observe() {}
    disconnect() {}
  }
  class FakeWebSocket {
    addEventListener(type: string, cb: (ev: { data: string }) => void) {
      if (type === 'message') wsListeners.push(cb)
    }
    send() {}
  }
  const locationObj = { origin: 'https://localhost', pathname: initialPathname }
  const historyObj = {
    pushState(_data: unknown, _unused: string, url?: string | URL | null) {
      if (typeof url === 'string') locationObj.pathname = url
    },
    replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
      if (typeof url === 'string') locationObj.pathname = url
    },
  }
  const win: Record<string, unknown> = {
    location: locationObj,
    history: historyObj,
    innerWidth: 1280,
    innerHeight: 800,
    fetch: vi.fn(async () => new Response('{}', { status: 200 })),
    WebSocket: FakeWebSocket,
    getComputedStyle: (el: MiniElement) => ({
      display: 'block',
      visibility: el.closest('.timeline-scroll--positioning, .topic-view__scroll--positioning') ? 'hidden' : 'visible',
    }),
  }
  const g = globalThis as Record<string, unknown>
  const saved = {
    window: g.window,
    document: g.document,
    MutationObserver: g.MutationObserver,
    PerformanceObserver: g.PerformanceObserver,
    requestAnimationFrame: g.requestAnimationFrame,
  }
  g.window = win
  g.document = doc
  g.MutationObserver = FakeMutationObserver
  g.PerformanceObserver = FakePerformanceObserver
  g.requestAnimationFrame = (cb: () => void) => {
    if (options.deferRaf) {
      rafQueue.push(cb)
      return rafQueue.length
    }
    cb()
    return 1
  }
  const flushRaf = () => {
    const pending = rafQueue.splice(0, rafQueue.length)
    for (const cb of pending) cb()
    return pending.length
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
  }
  try {
    const result = fn({
      doc,
      win,
      setPathname: (p: string) => { locationObj.pathname = p },
      triggerMutation: () => { for (const cb of mutationCallbacks) cb() },
      emitWsMessage: (payload: string) => { for (const cb of wsListeners) cb({ data: payload }) },
      observerCalls,
      flushRaf,
    })
    if (result instanceof Promise) return result.finally(restore) as T
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

describe('first-paint perceived-speed scenarios (#1184, #1183, #1181)', () => {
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
    expect(cfvSummary.invalidReasons).toEqual({ target_channel_mismatch: 1, authors_preloaded: 1 })
    expect(cfvSummary.timelineEndMs).toEqual({ p50: 100, p90: 120, p95: 120, max: 120 })
    expect(cfvSummary.authorsEndMs).toEqual({ p50: 120, p90: 200, p95: 200, max: 200 })
    expect(cfvSummary.authorLag).toEqual({ p50: 0, p90: 100, p95: 100, max: 100 })
    expect(cfvSummary.authorLagP90).toBe(100)
    expect(cfvSummary.targetChannelMatchedCount).toBe(2)

    const cfvAllInvalid = summarizeChannelFirstVisitCell(rtt80, [cfvRuns[2], cfvRuns[3]])
    expect(cfvAllInvalid.validRuns).toBe(0)
    expect(cfvAllInvalid.invalidReasons).toEqual({ target_channel_mismatch: 1, authors_preloaded: 1 })
    expect(cfvAllInvalid.authorLag).toBeNull()
    expect(cfvAllInvalid.authorLagP90).toBeNull()
  })

  it('generalized probe supports mid-page org-switch and switch-back phases without leaking data', async () => {
    const orgBChannel = md5Uuid('chan-b-1')
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, ({ doc, win, triggerMutation, emitWsMessage }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const fetchFn = win.fetch as typeof fetch
      const WsCtor = win.WebSocket as new (url: string) => unknown
      new WsCtor('wss://localhost/api/v1/ws')

      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const list = doc.createElement('div')
      list.setAttribute('class', 'timeline-list')

      const makeMsgRow = (id: string, senderName: string, visibleRect = true) => {
        const item = doc.createElement('li')
        item.setAttribute('class', 'timeline-list__item')
        item.setAttribute('data-message-id', id)
        const sender = doc.createElement('span')
        sender.setAttribute('class', 'ui-message-row__sender')
        sender.textContent = senderName
        item.appendChild(sender)
        ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          visibleRect
            ? ({ top: 100, left: 100, bottom: 160, right: 500, width: 400, height: 60 } as DOMRect)
            : ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 } as DOMRect)
        return item
      }

      const orgARow = makeMsgRow('msg-org-a-1', 'SECRET_ORG_A_USER')
      list.appendChild(orgARow)
      main.appendChild(list)
      doc.body.appendChild(main)
      triggerMutation()

      // Pre-switch API call must not appear in phase metrics.
      await fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        timelineVisibleMs: number | null
        firstNamedRowMs: number | null
        firstRowMs: number | null
        skeletonSeen: boolean
      }

      // Phase 1: org-switch to Org B
      probe.beginPhase({
        expectedOrg: ORG_B_ID,
        expectedChannel: null,
        templateAnyChannel: true,
        expectedUrlPrefix: `/o/${ORG_B_ID}/c/`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })

      // Old Org A DOM + URL must not satisfy Org B milestones.
      triggerMutation()
      expect(probe.timelineVisibleMs).toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      await fetchFn(`/api/v1/orgs/${ORG_B_ID}/me`)
      await fetchFn(`/api/v1/orgs/${ORG_B_ID}/startup`)
      await fetchFn(`/api/v1/orgs/${ORG_B_ID}/channels/${orgBChannel}/timeline`)

      // Swap DOM to Org B row and update URL via replaceState.
      list.removeChild(orgARow)
      const orgBRow = makeMsgRow('msg-org-b-1', 'SECRET_ORG_B_USER')
      list.appendChild(orgBRow)
      ;(win.history as History).replaceState(null, '', `/o/${ORG_B_ID}/c/${orgBChannel}`)

      const orgSnap = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
      expect(isOrgBChannelPathname(orgSnap.pathname)).toBe(true)
      expect(orgSnap.timelineVisibleMs).not.toBeNull()
      expect(orgSnap.timelinePaintedMs).not.toBeNull()
      expect(orgSnap.firstNamedRowMs).not.toBeNull()
      expect(orgSnap.apiCalls.map((c) => c.path)).toEqual([
        '/api/v1/orgs/{org}/me',
        '/api/v1/orgs/{org}/startup',
        '/api/v1/orgs/{org}/channels/{channel}/timeline',
      ])
      const orgClassified = classifyOrgSwitchRun({
        run: 1,
        targetChannelIsOrgB: isOrgBChannelPathname(orgSnap.pathname),
        timelineVisibleMs: orgSnap.timelineVisibleMs,
        timelinePaintedMs: orgSnap.timelinePaintedMs,
        firstNamedRowMs: orgSnap.firstNamedRowMs,
        apiCalls: orgSnap.apiCalls,
      })
      const orgJson = JSON.stringify(orgClassified)
      expect(orgJson).not.toContain(orgBChannel)
      expect(orgJson).not.toContain('SECRET_ORG_B_USER')
      expect(orgJson).not.toContain('SECRET_ORG_A_USER')

      // Phase 2: switch-back to c1 with Skeleton detection and WS resubscribe.
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
      // Show Timeline Skeleton before c1 row renders.
      const skeleton = doc.createElement('div')
      skeleton.setAttribute('class', 'ui-skeleton')
      skeleton.setAttribute('aria-busy', 'true')
      skeleton.setAttribute('aria-label', 'メッセージを読み込み中')
      main.appendChild(skeleton)
      triggerMutation()
      expect(probe.skeletonSeen).toBe(true)
      expect(probe.firstRowMs).toBeNull()

      // Zero-box row must not count as visible firstRowMs.
      const hiddenRow = makeMsgRow('msg-c1-zero', 'Sender', false)
      list.appendChild(hiddenRow)
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()

      // Real visible c1 row + WS subscribed event.
      main.removeChild(skeleton)
      list.appendChild(makeMsgRow('msg-c1-visible', 'Sender', true))
      triggerMutation()
      emitWsMessage(JSON.stringify({ type: 'subscribed', channel_id: HOT_CHANNEL_ID }))

      const sbSnap = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
      expect(sbSnap.firstRowMs).not.toBeNull()
      expect(sbSnap.timelinePaintedMs).not.toBeNull()
      expect(sbSnap.skeletonSeen).toBe(true)
      expect(sbSnap.wsResubscribedMs).not.toBeNull()

      // Phase 3: channel-first-visit to chan-a-51 (placeholder -> deactivated named row, ignoring pre-click c1 rows).
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: CHANNEL_FIRST_VISIT_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`)
      triggerMutation()
      // Pre-click c1 rows still in DOM must not satisfy target milestones.
      expect(probe.timelineVisibleMs).toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      await fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${CHANNEL_FIRST_VISIT_ID}/timeline`)
      const targetRow = makeMsgRow('msg-a51-1', 'メンバー', true)
      list.appendChild(targetRow)
      triggerMutation()
      expect(probe.timelineVisibleMs).not.toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      await fetchFn(`/api/v1/orgs/${ORG_A_ID}/message-authors`, { method: 'POST' })
      targetRow.querySelector('.ui-message-row__sender')!.textContent = 'Former Member 1（無効）'
      triggerMutation()

      const cfvSnap = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
      expect(cfvSnap.pathname).toBe(`/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`)
      expect(cfvSnap.timelineVisibleMs).not.toBeNull()
      expect(cfvSnap.timelinePaintedMs).not.toBeNull()
      expect(cfvSnap.firstNamedRowMs).not.toBeNull()
      expect(cfvSnap.apiCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'GET /api/v1/orgs/{org}/channels/{channel}/timeline',
        'POST /api/v1/orgs/{org}/message-authors',
      ])
    })())
  })

  it('fixes switch-back expectedRowCount from shared fixture before warm-up and aborts on server window disagreement', async () => {
    expect(SWITCH_BACK_EXPECTED_ROWS_CAP).toBe(50)
    expect(SWITCH_BACK_FIXTURE_SOURCE).toBe('load/hot-plans/seed.sql')
    expect(SWITCH_BACK_FIXTURE_HELD_ROWS).toBe(100_000)
    expect(computeSwitchBackExpectedRowCount(0)).toBe(0)
    expect(computeSwitchBackExpectedRowCount(12)).toBe(12)
    expect(computeSwitchBackExpectedRowCount(50)).toBe(50)
    expect(computeSwitchBackExpectedRowCount(100)).toBe(50)
    expect(() => computeSwitchBackExpectedRowCount(-1)).toThrow(/serverHeldRows/)

    const mockApi50 = {
      get: vi.fn(async () => ({
        status: () => 200,
        json: async () => ({ items: Array.from({ length: 50 }, (_, i) => ({ kind: 'message', id: `m-${i}` })) }),
      })),
    }
    const fixed50 = await verifySwitchBackExpectedRowCount(mockApi50 as never)
    expect(fixed50).toEqual({
      source: SWITCH_BACK_FIXTURE_SOURCE,
      fixtureHeldRows: SWITCH_BACK_FIXTURE_HELD_ROWS,
      expectedRowCount: 50,
      serverWindowRows: 50,
      verifiedBeforeWarmup: true,
    })
    expect(mockApi50.get).toHaveBeenCalledWith(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)

    // Held < 50 fixture agrees when server window matches.
    const mockApi12 = {
      get: vi.fn(async () => ({
        status: () => 200,
        json: async () => ({ items: Array.from({ length: 12 }, (_, i) => ({ kind: 'message', id: `m-${i}` })) }),
      })),
    }
    const fixed12 = await verifySwitchBackExpectedRowCount(mockApi12 as never, {
      fixtureHeldRows: 12,
      fixtureSource: 'small-fixture.sql',
    })
    expect(fixed12).toEqual({
      source: 'small-fixture.sql',
      fixtureHeldRows: 12,
      expectedRowCount: 12,
      serverWindowRows: 12,
      verifiedBeforeWarmup: true,
    })

    // Server window disagreeing with fixed fixture expectation must abort with a clear setup failure.
    await expect(
      verifySwitchBackExpectedRowCount(mockApi12 as never, { fixtureHeldRows: SWITCH_BACK_FIXTURE_HELD_ROWS }),
    ).rejects.toThrow(/Setup failure.*disagrees with fixed fixture expectation/)
    await expect(
      verifySwitchBackExpectedRowCount(mockApi50 as never, { fixtureHeldRows: 12 }),
    ).rejects.toThrow(/Setup failure.*disagrees with fixed fixture expectation/)

    // Verify first-paint.ts fixes and verifies switchBackReadiness before any warm-up navigation.
    const harnessSrc = readFileSync(new URL('./first-paint.ts', import.meta.url), 'utf8')
    const verifyIdx = harnessSrc.indexOf('await verifySwitchBackExpectedRowCount(')
    const warmupIdx = harnessSrc.indexOf('Running ${warmupRuns} warm-up navigations')
    expect(verifyIdx).toBeGreaterThan(-1)
    expect(warmupIdx).toBeGreaterThan(-1)
    expect(verifyIdx).toBeLessThan(warmupIdx)
  })

  it('switch-back readiness counts non-zero visible rows in .timeline-list with >=1 intersecting .timeline-scroll, requires no Skeleton and not loading, and supports held < 50', async () => {
    const makeScrollport = (doc: MiniDocument, rect = { top: 100, left: 0, bottom: 500, right: 800, width: 800, height: 400 }) => {
      const scroll = doc.createElement('div')
      scroll.setAttribute('class', 'timeline-scroll')
      ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return scroll
    }
    const makeRow = (
      doc: MiniDocument,
      id: string,
      opts: { setSize?: number; rect?: { top: number; left: number; bottom: number; right: number; width: number; height: number } } = {},
    ) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      if (opts.setSize !== undefined) item.setAttribute('aria-setsize', String(opts.setSize))
      const rect = opts.rect ?? { top: 120, left: 20, bottom: 180, right: 420, width: 400, height: 60 }
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return item
    }

    // Negative test 1: aria-setsize=50 on 1 or 12 rows, or overscan rows outside .timeline-scroll (even inside browser viewport),
    // or zero-box rows must NOT satisfy the 50-row gate.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      // Single mounted row with aria-setsize=50 must NOT satisfy the 50-row gate.
      list.appendChild(makeRow(doc, 'msg-1', { setSize: 50 }))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // 49 visible non-zero rows + 1 hidden row + 1 zero-box row must STILL NOT be ready.
      for (let i = 2; i <= 49; i++) list.appendChild(makeRow(doc, `msg-${i}`, { setSize: 50 }))
      const hiddenRow = makeRow(doc, 'msg-hidden', { setSize: 50 })
      hiddenRow.setAttribute('hidden', '')
      const zeroBoxRow = makeRow(doc, 'msg-zero', {
        setSize: 50,
        rect: { top: 120, left: 20, bottom: 120, right: 20, width: 0, height: 0 },
      })
      list.appendChild(hiddenRow)
      list.appendChild(zeroBoxRow)
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // 50th non-zero visible row in .timeline-list completes the gate -> ready.
      list.appendChild(makeRow(doc, 'msg-50'))
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // Negative test 2: Skeleton is rendered, even with 50 visible rows intersecting .timeline-scroll and not loading.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
        skeletonSeen: boolean
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      const skeleton = doc.createElement('div')
      skeleton.setAttribute('class', 'ui-skeleton')
      skeleton.setAttribute('aria-busy', 'true')
      skeleton.setAttribute('aria-label', 'メッセージを読み込み中')
      main.appendChild(skeleton)
      for (let i = 1; i <= 50; i++) list.appendChild(makeRow(doc, `msg-${i}`))
      triggerMutation()
      expect(probe.skeletonSeen).toBe(true)
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Removing Skeleton satisfies all three conditions.
      main.removeChild(skeleton)
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // Negative test 3: main timeline is loading (in-flight GET /timeline or disabled older loader),
    // even with 50 visible rows intersecting .timeline-scroll and no Skeleton.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      let resolveTimeline!: () => void
      const pendingTimeline = new Promise<Response>((resolve) => {
        resolveTimeline = () => resolve(new Response('{"items":[]}', { status: 200 }))
      })
      win.fetch = vi.fn(async () => pendingTimeline)
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const fetchFn = win.fetch as typeof fetch

      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const olderWrap = doc.createElement('div')
      olderWrap.setAttribute('class', 'timeline-older')
      const olderBtn = doc.createElement('button')
      olderWrap.appendChild(olderBtn)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(olderWrap)
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      // Start an in-flight GET /timeline and render 50 visible rows with no Skeleton.
      const timelineReq = fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)
      for (let i = 1; i <= 50; i++) list.appendChild(makeRow(doc, `msg-${i}`))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Even after the fetch finishes, DOM loading indicator (.timeline-older button[disabled]) still blocks ready.
      olderBtn.setAttribute('disabled', '')
      resolveTimeline()
      const res = await timelineReq
      await res.json()
      await Promise.resolve()
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Clearing loading allows readiness to be recorded on that frame.
      olderBtn.removeAttribute('disabled')
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // min(50, held) rule with held < 50 (e.g. held = 12): 11 rows is not ready, 12 rows is ready.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: computeSwitchBackExpectedRowCount(12),
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      for (let i = 1; i <= 11; i++) list.appendChild(makeRow(doc, `small-${i}`))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      list.appendChild(makeRow(doc, 'small-12'))
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())
  })

  it('switch-back readiness accepts a virtualized window: fewer mounted rows are ready only when aria-setsize reaches the expected count and the rows fill the scrollport', async () => {
    const scrollRect = { top: 100, left: 0, bottom: 500, right: 800, width: 800, height: 400 }
    const row = (doc: MiniDocument, id: string, top: number, setSize: number) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      item.setAttribute('aria-setsize', String(setSize))
      const rect = { top, left: 20, bottom: top + 60, right: 420, width: 400, height: 60 }
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return item
    }
    const run = async (rows: Array<{ top: number; setSize: number }>) => {
      let ready = false
      await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
        installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
        const main = doc.createElement('main')
        main.setAttribute('id', 'main-content')
        const scroll = doc.createElement('div')
        scroll.setAttribute('class', 'timeline-scroll')
        ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => scrollRect as DOMRect
        const list = doc.createElement('ul')
        list.setAttribute('class', 'timeline-list')
        scroll.appendChild(list)
        main.appendChild(scroll)
        doc.body.appendChild(main)
        const probe = win.__fp345 as { beginPhase: (opts: Record<string, unknown>) => number; firstRowMs: number | null }
        probe.beginPhase({
          expectedOrg: ORG_A_ID,
          expectedChannel: HOT_CHANNEL_ID,
          expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
          trackSkeleton: true,
          snapshotPreviousRows: true,
          switchBackExpectedRowCount: 50,
        })
        ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
        rows.forEach((r, k) => list.appendChild(row(doc, `v-${k}`, r.top, r.setSize)))
        triggerMutation()
        ready = probe.firstRowMs !== null
      })())
      return ready
    }
    // 12 mounted rows (VirtualRows' initial window) spanning past both scrollport edges, list of 50: ready.
    const window12 = Array.from({ length: 12 }, (_, k) => ({ top: 40 + k * 44, setSize: 50 }))
    expect(await run(window12)).toBe(true)
    // Same window but the list holds only 49 of the expected 50: not ready.
    expect(await run(window12.map((r) => ({ ...r, setSize: 49 })))).toBe(false)
    // List of 50 but the mounted rows fill only the top of the scrollport: not ready.
    expect(await run(Array.from({ length: 4 }, (_, k) => ({ top: 100 + k * 64, setSize: 50 })))).toBe(false)
    // List of 50 but the mounted rows leave the top of the scrollport empty: not ready.
    expect(await run(Array.from({ length: 4 }, (_, k) => ({ top: 300 + k * 64, setSize: 50 })))).toBe(false)
  })

  it('blocks readiness on pre-beginPhase target timeline GETs and rechecks rows, Skeleton, and loading on the paint frame', async () => {
    const makeScrollport = (doc: MiniDocument) => {
      const scroll = doc.createElement('div')
      scroll.setAttribute('class', 'timeline-scroll')
      ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
        ({ top: 100, left: 0, bottom: 500, right: 800, width: 800, height: 400 } as DOMRect)
      return scroll
    }
    const makeRow = (doc: MiniDocument, id: string) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
        ({ top: 120, left: 20, bottom: 180, right: 420, width: 400, height: 60 } as DOMRect)
      return item
    }

    // Case A: A target timeline GET started BEFORE beginPhase (while on c2) and still in flight must block readiness,
    // while an in-flight GET for c2 does not block c1 readiness.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      let resolveTargetTimeline!: () => void
      const pendingTarget = new Promise<Response>((resolve) => {
        resolveTargetTimeline = () => resolve(new Response('{"items":[]}', { status: 200 }))
      })
      const pendingOther = new Promise<Response>(() => {})
      win.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        return url.includes(HOT_CHANNEL_ID) ? pendingTarget : pendingOther
      })
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: SWITCH_BACK_CHANNEL_2_ID })
      const fetchFn = win.fetch as typeof fetch

      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      // Start both a c1 (target) GET and a c2 (other) GET BEFORE beginPhase.
      const prePhaseTargetReq = fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)
      void fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${SWITCH_BACK_CHANNEL_2_ID}/timeline`)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 5,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
      for (let i = 1; i <= 5; i++) list.appendChild(makeRow(doc, `pre-${i}`))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Resolving the pre-beginPhase target timeline GET unblocks readiness (even while c2's GET is still pending).
      resolveTargetTimeline()
      const res = await prePhaseTargetReq
      await res.json()
      await Promise.resolve()
      await Promise.resolve()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // Case B: With deferred rAF, if rows, Skeleton, or loading regresses before the paint frame fires,
    // the paint frame recheck fails and keeps waiting until all three hold on a paint frame.
    await withScenarioProbeGlobals(
      `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
      ({ doc, win, triggerMutation, flushRaf }) => (async () => {
        let resolveLateTimeline!: () => void
        const pendingLate = new Promise<Response>((resolve) => {
          resolveLateTimeline = () => resolve(new Response('{"items":[]}', { status: 200 }))
        })
        win.fetch = vi.fn(async () => pendingLate)
        installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
        const fetchFn = win.fetch as typeof fetch

        const main = doc.createElement('main')
        main.setAttribute('id', 'main-content')
        const scroll = makeScrollport(doc)
        const list = doc.createElement('ul')
        list.setAttribute('class', 'timeline-list')
        scroll.appendChild(list)
        main.appendChild(scroll)
        doc.body.appendChild(main)

        const probe = win.__fp345 as {
          beginPhase: (opts: Record<string, unknown>) => number
          firstRowMs: number | null
          timelinePaintedMs: number | null
        }
        probe.beginPhase({
          expectedOrg: ORG_A_ID,
          expectedChannel: HOT_CHANNEL_ID,
          expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
          trackSkeleton: true,
          snapshotPreviousRows: true,
          switchBackExpectedRowCount: 5,
        })
        ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
        const rows = Array.from({ length: 5 }, (_, i) => makeRow(doc, `raf-${i + 1}`))
        for (const r of rows) list.appendChild(r)

        // Sub-case B1: Skeleton appears before rAF fires.
        triggerMutation()
        const skeleton = doc.createElement('div')
        skeleton.setAttribute('class', 'ui-skeleton')
        main.appendChild(skeleton)
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).toBeNull()
        expect(probe.timelinePaintedMs).toBeNull()
        main.removeChild(skeleton)

        // Sub-case B2: Row count drops below expected before rAF fires.
        triggerMutation()
        list.removeChild(rows[4])
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).toBeNull()
        expect(probe.timelinePaintedMs).toBeNull()
        list.appendChild(rows[4])

        // Sub-case B3: Target timeline GET starts before rAF fires.
        triggerMutation()
        const lateReq = fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).toBeNull()
        expect(probe.timelinePaintedMs).toBeNull()

        // Once the late GET finishes and all three hold across the paint frame, readiness is recorded.
        resolveLateTimeline()
        const res = await lateReq
        await res.json()
        await Promise.resolve()
        await Promise.resolve()
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).not.toBeNull()
        expect(probe.timelinePaintedMs).not.toBeNull()
      })(),
      { deferRaf: true },
    )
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

  it('counts post-click switch-back readiness timeouts as incomplete_page through measureSwitchBackRun even when target URL is never reached', async () => {
    const [rtt80] = parseNetworkProfiles('80')
    expect(resolveSwitchBackPostClickFailure({ timedOut: false })).toBeNull()
    expect(resolveSwitchBackPostClickFailure({ timedOut: true })).toBe('incomplete_page')

    let waitForFunctionCalls = 0
    let evaluateCalls = 0
    const mockPage = {
      addInitScript: vi.fn(async () => {}),
      goto: vi.fn(async () => null),
      waitForSelector: vi.fn(async () => null),
      waitForFunction: vi.fn(async () => {
        waitForFunctionCalls += 1
        // 1: start timeline on c1, 2: switch to c2, 3: post-click wait for switch-back to c1 -> times out.
        if (waitForFunctionCalls === 3) {
          throw new Error('page.waitForFunction: Timeout 30000ms exceeded.')
        }
        return null
      }),
      evaluate: vi.fn(async () => {
        evaluateCalls += 1
        if (evaluateCalls === 1) return true // clickedC2
        if (evaluateCalls === 2) return { ok: true as const } // clickedC1
        const snapshot: PhaseMetricsSnapshot = {
          pathname: `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
          phaseStartMs: 1000,
          timelineVisibleMs: null,
          timelinePaintedMs: null,
          firstNamedRowMs: null,
          firstRowMs: null,
          skeletonSeen: false,
          wsResubscribedMs: null,
          apiCalls: [],
        }
        return snapshot
      }),
      close: vi.fn(async () => {}),
    }
    const mockContext = {
      newPage: vi.fn(async () => mockPage),
      newCDPSession: vi.fn(async () => ({ send: vi.fn(async () => {}) })),
      close: vi.fn(async () => {}),
    }
    const mockBrowser = {
      newContext: vi.fn(async () => mockContext),
    }

    const neverReachedTargetUrl = await measureSwitchBackRun({
      browser: mockBrowser as never,
      viewport: { width: 1280, height: 800 },
      storageState: { cookies: [], origins: [] },
      baseUrl: 'http://127.0.0.1:4173',
      network: rtt80,
      runNumber: 1,
      expectedRowCount: 50,
      settleMs: 0,
      installProbe: () => {},
    })

    expect(waitForFunctionCalls).toBe(3)
    expect(neverReachedTargetUrl.valid).toBe(false)
    expect(neverReachedTargetUrl.invalidReason).toBe('incomplete_page')
    expect(neverReachedTargetUrl.targetChannelMatched).toBe(false)

    const summary = summarizeSwitchBackCell(rtt80, [neverReachedTargetUrl])
    expect(summary.incompletePageCount).toBe(1)
    expect(summary.readinessFailureCount).toBe(1)
    expect(summary.invalidReasons).toEqual({ incomplete_page: 1 })
    expect(summary.metEligible).toBe(false)
    expect(summary.comparisonStatus).toBe('INCONCLUSIVE')
  })

  it('keeps MutationObserver options unchanged from 40af9b17 for load, org-switch, and channel-first-visit and expands only for switch-back', () => {
    const expectedBaseOptions: MutationObserverInit = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'inert', 'aria-busy', 'hidden', 'aria-hidden', 'style'],
    }

    withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, ({ win, observerCalls }) => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      // load scenario: exact 40af9b17 options (no disabled, no aria-setsize).
      expect(observerCalls).toEqual([{ options: expectedBaseOptions }])

      const probe = win.__fp345 as { beginPhase: (opts: Record<string, unknown>) => number }

      // org-switch scenario: observer options stay unchanged from 40af9b17.
      probe.beginPhase({
        expectedOrg: ORG_B_ID,
        expectedChannel: null,
        templateAnyChannel: true,
        expectedUrlPrefix: `/o/${ORG_B_ID}/c/`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      expect(observerCalls).toEqual([{ options: expectedBaseOptions }])

      // channel-first-visit scenario: observer options stay unchanged from 40af9b17.
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: CHANNEL_FIRST_VISIT_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      expect(observerCalls).toEqual([{ options: expectedBaseOptions }])

      // switch-back scenario: expands attributeFilter with 'disabled' only (never 'aria-setsize').
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      expect(observerCalls).toHaveLength(2)
      expect(observerCalls[1].options).toEqual({
        ...expectedBaseOptions,
        attributeFilter: ['class', 'inert', 'aria-busy', 'hidden', 'aria-hidden', 'style', 'disabled'],
      })

      // Returning to a non-switch-back phase restores exact 40af9b17 options.
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: CHANNEL_FIRST_VISIT_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      expect(observerCalls).toHaveLength(3)
      expect(observerCalls[2].options).toEqual(expectedBaseOptions)
    })
  })

  it('passes the 50-row switch-back gate with realistic 32 px rows + 4 px gap in an 800 px viewport and requires >=1 row intersecting the scrollport', async () => {
    const makeScrollport = (
      doc: MiniDocument,
      rect = { top: 0, left: 0, bottom: 800, right: 1280, width: 1280, height: 800 },
    ) => {
      const scroll = doc.createElement('div')
      scroll.setAttribute('class', 'timeline-scroll')
      ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return scroll
    }
    const makeStackedRow = (doc: MiniDocument, id: string, index: number, topOffset = 0) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      const top = topOffset + index * (32 + 4)
      const rect = { top, left: 16, bottom: top + 32, right: 1200, width: 1184, height: 32 }
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return item
    }

    // 50 rows of 32 px + 4 px gap in an 800 px scrollport: only 23 intersect [0, 800], yet all 50 are rendered non-zero and not hidden -> ready.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      for (let i = 0; i < 49; i++) list.appendChild(makeStackedRow(doc, `real-${i + 1}`, i))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      list.appendChild(makeStackedRow(doc, 'real-50', 49))
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // 50 rendered non-zero rows that are ALL outside the scrollport (0 intersecting) must NOT satisfy readiness.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      for (let i = 0; i < 50; i++) list.appendChild(makeStackedRow(doc, `offscreen-${i + 1}`, i, 900))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()
    })())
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

  it('records switch-back firstRowMs on the first ready animation frame rather than backdating to an earlier DOM sample', async () => {
    let fakeNow = 100
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    try {
      await withScenarioProbeGlobals(
        `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
        ({ doc, win, triggerMutation, flushRaf }) => (async () => {
          installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
          const main = doc.createElement('main')
          main.setAttribute('id', 'main-content')
          const scroll = doc.createElement('div')
          scroll.setAttribute('class', 'timeline-scroll')
          ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
            ({ top: 0, left: 0, bottom: 800, right: 1280, width: 1280, height: 800 } as DOMRect)
          const list = doc.createElement('ul')
          list.setAttribute('class', 'timeline-list')
          scroll.appendChild(list)
          main.appendChild(scroll)
          doc.body.appendChild(main)

          const probe = win.__fp345 as {
            beginPhase: (opts: Record<string, unknown>) => number
            firstRowMs: number | null
            timelinePaintedMs: number | null
          }
          fakeNow = 100
          probe.beginPhase({
            expectedOrg: ORG_A_ID,
            expectedChannel: HOT_CHANNEL_ID,
            expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
            trackSkeleton: true,
            snapshotPreviousRows: true,
            switchBackExpectedRowCount: 5,
          })
          ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

          for (let i = 0; i < 5; i++) {
            const item = doc.createElement('li')
            item.setAttribute('class', 'timeline-list__item')
            item.setAttribute('data-message-id', `raf-ts-${i + 1}`)
            ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
              ({ top: i * 36, left: 16, bottom: i * 36 + 32, right: 1200, width: 1184, height: 32 } as DOMRect)
            list.appendChild(item)
          }

          // DOM becomes ready at t=110; paint frame arrives 15 ms later at t=125.
          fakeNow = 110
          triggerMutation()
          expect(probe.firstRowMs).toBeNull()
          expect(probe.timelinePaintedMs).toBeNull()

          fakeNow = 125
          expect(flushRaf()).toBe(1)
          expect(probe.firstRowMs).toBe(125)
          expect(probe.timelinePaintedMs).toBe(125)
        })(),
        { deferRaf: true },
      )
    } finally {
      nowSpy.mockRestore()
    }
  })
})
