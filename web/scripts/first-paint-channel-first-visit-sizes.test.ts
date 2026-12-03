import { expect, test, vi } from 'vitest'
import { checkFirstPaintEligibility } from './first-paint-eligibility.ts'
import {
  CHANNEL_FIRST_VISIT_ID,
  ORG_A_ID,
  classifyChannelFirstVisitRun,
  summarizeChannelFirstVisitCell,
  type ScenarioApiCall,
} from './first-paint-scenarios-summary.ts'
import { withScenarioProbeGlobals } from './first-paint-scenarios-test-helpers.ts'
import { extractPhaseMetricsInPage } from './first-paint-scenarios.ts'
import { installFirstPaintProbe } from './first-paint.ts'

const timelinePath = '/api/v1/orgs/{org}/channels/{channel}/timeline'
const authorsPath = '/api/v1/orgs/{org}/message-authors'
const network = { label: 'rtt-80ms', rttMs: 80, cdp: null } as const

test('extracts response body sizes by fetch URL and start time and counts UTF-8 request bytes', async () => {
  const pathname = `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`
  const timeline = `/api/v1/orgs/${ORG_A_ID}/channels/${CHANNEL_FIRST_VISIT_ID}/timeline`
  const authors = `/api/v1/orgs/${ORG_A_ID}/message-authors`
  let now = 10
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const entry = (startTime: number, encodedBodySize: number, decodedBodySize: number) =>
    ({ initiatorType: 'fetch', startTime, encodedBodySize, decodedBodySize, transferSize: encodedBodySize + 300 })
  const entries = vi.spyOn(performance, 'getEntriesByName').mockImplementation((name, type) => {
    expect(type).toBe('resource')
    return ({
      [`https://localhost${timeline}?before_position=20`]: [entry(11, 850, 1_800), entry(61, 701, 1_401)],
      [`https://localhost${timeline}?before_position=10`]: [entry(41, 600, 1_200)],
      [`https://localhost${authors}`]: [entry(81, 70, 148)],
    }[name] ?? []) as PerformanceResourceTiming[]
  })
  try {
    await withScenarioProbeGlobals(pathname, async ({ win }) => {
      win.fetch = async () => {
        now += 5
        return new Response('{}')
      }
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: CHANNEL_FIRST_VISIT_ID })
      const fetchFn = win.fetch as typeof fetch
      await fetchFn(`${timeline}?before_position=20`)
      const probe = win.__fp345 as { beginPhase: (options: Record<string, unknown>) => void }
      probe.beginPhase({ expectedOrg: ORG_A_ID, expectedChannel: CHANNEL_FIRST_VISIT_ID, captureApiBodySizes: true })

      now = 20
      await fetchFn(`${timeline}?before_position=20`)
      now = 40
      await fetchFn(`${timeline}?before_position=10`)
      now = 60
      await fetchFn(`${timeline}?before_position=20`)
      now = 80
      await fetchFn(authors, { method: 'POST', body: '{"name":"名"}' })

      const { apiCalls } = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
      expect(apiCalls).toHaveLength(4)
      expect(apiCalls[0]).toMatchObject({ method: 'GET', path: timelinePath, start: 5, requestBodyBytes: 0 })
      expect(apiCalls[0]).not.toHaveProperty('responseEncodedBodyBytes')
      expect(apiCalls[1]).toMatchObject({ requestBodyBytes: 0, responseEncodedBodyBytes: 600, responseDecodedBodyBytes: 1_200 })
      expect(apiCalls[2]).toMatchObject({ requestBodyBytes: 0, responseEncodedBodyBytes: 701, responseDecodedBodyBytes: 1_401 })
      expect(apiCalls[3]).toMatchObject({
        method: 'POST', path: authorsPath, status: 200, requestBodyBytes: 14,
        responseEncodedBodyBytes: 70, responseDecodedBodyBytes: 148,
      })
    })
  } finally {
    entries.mockRestore()
    clock.mockRestore()
  }
})

function firstVisitRun(run: number, apiCalls: ScenarioApiCall[]) {
  return classifyChannelFirstVisitRun({
    run, apiCalls, targetChannelMatched: true, timelineVisibleMs: 40, timelinePaintedMs: 45, firstNamedRowMs: 60,
  }, { requireAuthorLookup: false })
}

const timeline = { method: 'GET', path: timelinePath, start: 1, duration: 38, status: 200 }
const authors = { method: 'POST', path: authorsPath, start: 41, duration: 13, status: 200 }
const sizedTimeline = { ...timeline, requestBodyBytes: 0, responseEncodedBodyBytes: 100, responseDecodedBodyBytes: 400 }

test('summarizes each endpoint and sums both endpoints within each run before taking percentiles', () => {
  const withLookup = firstVisitRun(1, [
    sizedTimeline,
    { ...authors, requestBodyBytes: 10, responseEncodedBodyBytes: 25, responseDecodedBodyBytes: 80 },
    { ...authors, requestBodyBytes: 20, responseEncodedBodyBytes: 50, responseDecodedBodyBytes: 120 },
    { ...sizedTimeline, path: '/api/v1/orgs/{org}/members' },
  ])
  const withoutLookup = firstVisitRun(2, [
    { ...sizedTimeline, responseEncodedBodyBytes: 160, responseDecodedBodyBytes: 500 },
  ])
  expect(withLookup.timelineAndAuthorsBodyBytes).toEqual({
    requestBodyBytes: 30, responseEncodedBodyBytes: 175, responseDecodedBodyBytes: 600,
  })
  expect(withoutLookup.timelineAndAuthorsBodyBytes).toEqual({
    requestBodyBytes: 0, responseEncodedBodyBytes: 160, responseDecodedBodyBytes: 500,
  })
  expect(summarizeChannelFirstVisitCell(network, [withLookup, withoutLookup]).apiBodyBytes).toEqual({
    timeline: {
      runCount: 2,
      requestBodyBytes: { p50: 0, p95: 0 },
      responseEncodedBodyBytes: { p50: 100, p95: 160 },
      responseDecodedBodyBytes: { p50: 400, p95: 500 },
    },
    messageAuthors: {
      runCount: 1,
      requestBodyBytes: { p50: 10, p95: 20 },
      responseEncodedBodyBytes: { p50: 25, p95: 50 },
      responseDecodedBodyBytes: { p50: 80, p95: 120 },
    },
    timelineAndAuthors: {
      requestBodyBytes: { p50: 0, p95: 30 },
      responseEncodedBodyBytes: { p50: 160, p95: 175 },
      responseDecodedBodyBytes: { p50: 500, p95: 600 },
    },
  })
})

test('reports zero lookup runs and preserves unknown sizes for calls without size data', () => {
  const withoutLookup = firstVisitRun(1, [sizedTimeline])
  expect(summarizeChannelFirstVisitCell(network, [withoutLookup]).apiBodyBytes?.messageAuthors).toEqual({
    runCount: 0, requestBodyBytes: null, responseEncodedBodyBytes: null, responseDecodedBodyBytes: null,
  })

  const missingResponse = firstVisitRun(2, [sizedTimeline, { ...authors, requestBodyBytes: 20 }])
  expect(missingResponse.timelineAndAuthorsBodyBytes).toEqual({ requestBodyBytes: 20 })
  expect(summarizeChannelFirstVisitCell(network, [missingResponse]).apiBodyBytes?.messageAuthors).toEqual({
    runCount: 1, requestBodyBytes: { p50: 20, p95: 20 }, responseEncodedBodyBytes: null, responseDecodedBodyBytes: null,
  })
})

test('accepts older first-visit JSON without size fields for eligibility and summaries', () => {
  const legacyRun = firstVisitRun(1, [timeline, authors])
  const { apiBodyBytes, ...legacySummary } = summarizeChannelFirstVisitCell(network, [legacyRun])
  expect(apiBodyBytes?.timeline).toEqual({
    runCount: 1, requestBodyBytes: null, responseEncodedBodyBytes: null, responseDecodedBodyBytes: null,
  })
  const legacyReport = JSON.parse(JSON.stringify({
    scenario: 'channel-first-visit',
    channelFirstVisitSetup: { file: 'load/hot-plans/channel-first-visit.sql' },
    rttProfilesMs: [80],
    runsPerCell: 1,
    summaries: [legacySummary],
    rawCells: { 'channel-first-visit|rtt-80ms|warm': [legacyRun] },
  }))
  expect(legacyReport.rawCells['channel-first-visit|rtt-80ms|warm'][0]).not.toHaveProperty('timelineAndAuthorsBodyBytes')
  expect(checkFirstPaintEligibility([legacyReport])).toEqual({ ok: true, failures: [] })
})
