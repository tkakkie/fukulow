import { errors } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import { parseNetworkProfiles } from './first-paint.ts'
import { accessRunMetrics, measureAccessSwitchBackRun } from './first-paint-switch-back-access.ts'
import {
  holdAccessRefreshInPage, readAccessFramesInPage, refreshObservationInPage, releaseAccessRefreshInPage,
  returnToChannelInPage, switchToChannelInPage, waitForAccessTimelineInPage,
} from './first-paint-switch-back-access-probe.ts'
import { validateAccessSwitchBackConfig } from './first-paint-switch-back-cells.ts'
import {
  CONFIRMED_SWITCH_BACK_ARMS,
  PRIVATE_CHANNEL_ID,
  createRevokedMembership,
  verifySwitchBackAccess,
} from './first-paint-switch-back-fixture.ts'
import { extractPhaseMetricsInPage } from './first-paint-scenarios.ts'
import { HOT_CHANNEL_ID, ORG_A_ID, parseScenario, summarizeAccessSwitchBackCell } from './first-paint-scenarios-summary.ts'
import { md5Uuid } from './first-paint-scenarios-test-helpers.ts'

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }))

function response(status: number, body?: unknown) {
  return { status: () => status, json: async () => body }
}

const runBase = {
  arm: 'after' as const, viewport: { width: 1280, height: 800 }, baseUrl: 'https://localhost:1234',
  storageState: { cookies: [], origins: [] }, runNumber: 1, expectedRowCount: 50, rttMs: 0,
  channelId: HOT_CHANNEL_ID, setRtt: vi.fn(), seedIds: [], installProbe: vi.fn(),
}

const frames = { rowPainted: true, rowPaintedBeforeSubscribed: true, targetFrames: 2, unavailableShown: false }

function mockBrowser(args: {
  channelId?: string
  refreshCompleted?: boolean
  refreshWaitMs?: number | null
  refreshError?: Error
  onReturn?: () => void
  failWhileAway?: boolean
  incompleteReturn?: boolean
  losePageOnReturn?: boolean
  observedFrames?: typeof frames
} = {}) {
  let report: (() => void) | undefined
  const page = {
    exposeFunction: vi.fn(async (_name: string, receive: () => void) => { report = receive }),
    addInitScript: vi.fn(), goto: vi.fn(), waitForSelector: vi.fn(),
    waitForFunction: vi.fn(async (fn, options?: { path: string; requireSubscribed: boolean }) => {
      if (fn === refreshObservationInPage && args.refreshError) throw args.refreshError
      if (fn === waitForAccessTimelineInPage && !options?.requireSubscribed && args.failWhileAway) throw new Error('c2_not_ready')
      if (fn === waitForAccessTimelineInPage && !options?.requireSubscribed && args.incompleteReturn &&
          options?.path.endsWith(HOT_CHANNEL_ID)) throw new errors.TimeoutError('c1_timeline_timeout')
      return { jsonValue: async () => fn === refreshObservationInPage ? { refreshWaitMs: args.refreshWaitMs } : undefined }
    }),
    evaluate: vi.fn(async (fn) => {
      if (fn === switchToChannelInPage) return 100
      if (fn === returnToChannelInPage) {
        args.onReturn?.()
        if (args.losePageOnReturn) {
          report?.()
          throw new Error('page_closed')
        }
        return 1_100
      }
      if (fn === releaseAccessRefreshInPage) return undefined
      if (args.losePageOnReturn) throw new Error('page_closed')
      if (fn === refreshObservationInPage) return { refreshCompleted: args.refreshCompleted ?? false }
      if (fn === readAccessFramesInPage) return args.observedFrames ?? frames
      if (fn === extractPhaseMetricsInPage) return {
        pathname: `/o/${ORG_A_ID}/c/${args.channelId ?? HOT_CHANNEL_ID}`,
        firstRowMs: args.channelId || args.incompleteReturn ? null : 30,
        timelinePaintedMs: args.channelId || args.incompleteReturn ? null : 30,
        skeletonSeen: true, wsResubscribedMs: 15, apiCalls: [],
      }
      throw new Error('Unexpected mock evaluate')
    }),
  }
  const context = { newPage: async () => page, close: vi.fn() }
  return { browser: { newContext: async () => context } as never, page, context }
}

it('rejects an S1 seed with a Guest Member, a private target or an unexpected Member', async () => {
  async function verify(role: string, visibility: string, id = md5Uuid('user-a-2')) {
    const get = vi.fn().mockResolvedValueOnce(response(200, { member: { id, role } }))
      .mockResolvedValueOnce(response(200, { visibility }))
    return verifySwitchBackAccess({ get }, false)
  }
  await expect(verify('guest', 'public')).rejects.toThrow('confirmed_member_is_guest')
  await expect(verify('member', 'private')).rejects.toThrow('confirmed_channel_not_public')
  await expect(verify('member', 'public', 'different-member')).rejects.toThrow('unexpected_seed_member')
  await expect(verify('member', 'public')).resolves.toEqual({ channelId: HOT_CHANNEL_ID, role: 'member', visibility: 'public' })
})

it('does not time an S1 return when the 40 s wait expires', async () => {
  const { browser, page } = mockBrowser({ refreshWaitMs: null })
  const setRtt = vi.fn()
  const result = await measureAccessSwitchBackRun({ ...runBase, browser, setRtt, rttMs: 80, scenario: 'switch-back-confirmed' })
  expect(result).toMatchObject({ valid: false, invalidReason: 'refresh_pair_timeout_40s', refreshWaitMs: null })
  expect(page.evaluate.mock.calls.some(([fn]) => fn === returnToChannelInPage)).toBe(false)
  expect(setRtt).toHaveBeenCalledExactlyOnceWith(0)
})

it('uses the 40 s refresh reason when Playwright times out before the page reports it', async () => {
  const { browser, page } = mockBrowser({ refreshError: new errors.TimeoutError('page.waitForFunction: Timeout 40000ms exceeded') })
  const result = await measureAccessSwitchBackRun({ ...runBase, browser, scenario: 'switch-back-confirmed' })
  expect(result).toMatchObject({ valid: false, invalidReason: 'refresh_pair_timeout_40s', refreshWaitMs: null })
  expect(page.waitForFunction.mock.calls.some(([fn]) => fn === holdAccessRefreshInPage)).toBe(false)
  expect(page.evaluate).not.toHaveBeenCalledWith(releaseAccessRefreshInPage)
})

it('keeps S1 incomplete when a visible target row never passes full timeline readiness', async () => {
  const { browser } = mockBrowser({ refreshWaitMs: 1_000, incompleteReturn: true })
  const result = await measureAccessSwitchBackRun({ ...runBase, browser, scenario: 'switch-back-confirmed' })
  expect(result).toMatchObject({
    valid: false, invalidReason: 'incomplete_page', rowPainted: true, skeletonSeen: true,
    firstRowMs: null, timelinePaintedMs: null,
  })
})

it('keeps S2 refreshes held from departure through the click and releases at the cell RTT', async () => {
  const { browser, page } = mockBrowser()
  const setRtt = vi.fn()
  const result = await measureAccessSwitchBackRun({
    ...runBase, browser, setRtt, rttMs: 80, arm: 'before', scenario: 'switch-back-unconfirmed',
  })
  const evaluateOrder = (fn: unknown) => page.evaluate.mock.invocationCallOrder[page.evaluate.mock.calls.findIndex(([call]) => call === fn)]!
  const holdOrder = page.waitForFunction.mock.invocationCallOrder[
    page.waitForFunction.mock.calls.findIndex(([fn]) => fn === holdAccessRefreshInPage)
  ]!
  expect(result.valid).toBe(true)
  expect(holdOrder).toBeLessThan(evaluateOrder(switchToChannelInPage))
  expect(setRtt.mock.calls).toEqual([[80], [0]])
  expect(setRtt.mock.invocationCallOrder[0]).toBeLessThan(evaluateOrder(returnToChannelInPage))
  expect(evaluateOrder(returnToChannelInPage)).toBeLessThan(evaluateOrder(releaseAccessRefreshInPage))
  expect(evaluateOrder(releaseAccessRefreshInPage)).toBeLessThan(evaluateOrder(refreshObservationInPage))
  expect(evaluateOrder(releaseAccessRefreshInPage)).toBeLessThan(setRtt.mock.invocationCallOrder[1]!)
  expect(page.evaluate.mock.calls.filter(([fn]) => fn === releaseAccessRefreshInPage)).toHaveLength(1)
})

it.each([
  { failWhileAway: true, reason: 'c2_not_ready' },
  { losePageOnReturn: true, reason: 'page_closed' },
])('releases the S2 hold on $reason', async ({ reason, ...args }) => {
  const { browser, page, context } = mockBrowser(args)
  const result = await measureAccessSwitchBackRun({ ...runBase, browser, scenario: 'switch-back-unconfirmed' })
  expect(result).toMatchObject({ valid: false, invalidReason: reason })
  const releaseIndex = page.evaluate.mock.calls.findIndex(([fn]) => fn === releaseAccessRefreshInPage)
  expect(releaseIndex).toBeGreaterThanOrEqual(0)
  expect(page.evaluate.mock.invocationCallOrder[releaseIndex]).toBeLessThan(context.close.mock.invocationCallOrder[0]!)
})

it('counts a forbidden S2 frame in an invalid run and lets exposure override inconclusive', async () => {
  const { browser } = mockBrowser({ refreshCompleted: true })
  const scenario = 'switch-back-unconfirmed'
  const result = await measureAccessSwitchBackRun({ ...runBase, browser, scenario })
  expect(result).toMatchObject({ valid: false, invalidReason: 'refresh_completed_before_return', exposureObserved: true })
  const cell = summarizeAccessSwitchBackCell(scenario, parseNetworkProfiles('80')[0]!, [result])
  expect(cell).toMatchObject({
    runs: 1, validRuns: 0, exposureObserved: true, comparisonStatus: 'Not MET', firstRowMs: null,
    exposedRuns: 1, rowPaintedBeforeSubscribedCount: 1, skeletonSeenCount: 1,
    invalidReasons: { refresh_completed_before_return: 1 },
  })
  const before = accessRunMetrics({ ...runBase, arm: 'before', scenario, frames, failureReason: 'incomplete_page' })
  expect(summarizeAccessSwitchBackCell(scenario, parseNetworkProfiles('80')[0]!, [before])).toMatchObject({
    comparisonStatus: 'INCONCLUSIVE', exposureObserved: false,
  })
})

it('restores Membership between revoked runs and preserves exposure when the page closes', async () => {
  let granted = true
  const owner = {
    delete: vi.fn(async () => { granted = false; return response(204) }),
    post: vi.fn(async () => { granted = true; return response(204) }),
  }
  const member = { get: vi.fn(async () => response(granted ? 200 : 404)) }
  const membership = createRevokedMembership(owner as never, member as never)
  const scenario = 'switch-back-revoked'
  const channelId = PRIVATE_CHANNEL_ID
  const first = mockBrowser({ channelId, losePageOnReturn: true, onReturn: () => expect(granted).toBe(false) })
  const second = mockBrowser({ channelId, observedFrames: { ...frames, rowPainted: false, rowPaintedBeforeSubscribed: false, unavailableShown: true },
    onReturn: () => expect(granted).toBe(false) })
  const options = { ...runBase, scenario, channelId, membership } as const
  await expect(measureAccessSwitchBackRun({ ...options, browser: first.browser })).resolves.toMatchObject({
    valid: false, invalidReason: 'page_closed', exposureObserved: true,
  })
  expect(granted).toBe(true)
  expect(first.context.close.mock.invocationCallOrder[0]).toBeLessThan(owner.post.mock.invocationCallOrder[0]!)
  await expect(measureAccessSwitchBackRun({ ...options, browser: second.browser })).resolves.toMatchObject({
    valid: true, exposureObserved: false, unavailableShown: true, firstRowMs: null,
  })
  const memberId = md5Uuid('user-a-2')
  const path = `/api/v1/orgs/${ORG_A_ID}/channels/${PRIVATE_CHANNEL_ID}/members`
  expect(owner.delete).toHaveBeenCalledWith(`${path}/${memberId}`)
  expect(owner.post).toHaveBeenCalledWith(path, { data: { member_id: memberId } })
  expect(owner.post).toHaveBeenCalledTimes(2)
  expect(granted).toBe(true)
})

it('limits the revoked control to the approved after arm at 0 ms', () => {
  const { before, after } = CONFIRMED_SWITCH_BACK_ARMS
  const scenario = 'switch-back-revoked'
  expect(parseScenario(scenario)).toBe(scenario)
  expect(parseScenario('switch-back-confirmed')).toBe('switch-back-confirmed')
  expect(parseScenario('switch-back-unconfirmed')).toBe('switch-back-unconfirmed')
  expect(validateAccessSwitchBackConfig(scenario, after, parseNetworkProfiles('0'))).toBe('after')
  expect(() => validateAccessSwitchBackConfig(scenario, before, parseNetworkProfiles('0'))).toThrow(/after arm/)
  expect(() => validateAccessSwitchBackConfig(scenario, after, parseNetworkProfiles('0,80'))).toThrow(/RTT_MS=0/)
  expect(() => validateAccessSwitchBackConfig('switch-back-confirmed', 'unknown', parseNetworkProfiles('0,80,250'))).toThrow(/SOURCE_SHA/)
})
