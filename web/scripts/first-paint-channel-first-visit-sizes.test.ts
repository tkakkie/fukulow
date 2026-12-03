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
const phase = { expectedOrg: ORG_A_ID, expectedChannel: CHANNEL_FIRST_VISIT_ID }
const timelineUrl = `/api/v1/orgs/${ORG_A_ID}/channels/${CHANNEL_FIRST_VISIT_ID}/timeline`
const authorsUrl = `/api/v1/orgs/${ORG_A_ID}/message-authors`

function entry(startTime: number, encodedBodySize: number, decodedBodySize: number): PerformanceResourceTiming {
  return { initiatorType: 'fetch', startTime, encodedBodySize, decodedBodySize } as PerformanceResourceTiming
}

type CaptureOptions = { captureApiBodySizes?: boolean }

async function withBodySizeProbe(testProbe: (probe: {
  fetchFn: typeof fetch
  beginPhase: (options: CaptureOptions) => void
  setTime: (time: number) => void
  failNextFetch: (error: Error) => void
}) => Promise<void>, timings: Record<string, PerformanceResourceTiming[]> = {}) {
  let now = 10
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const entries = vi.spyOn(performance, 'getEntriesByName').mockImplementation((name, type) => {
    expect(type).toBe('resource')
    return timings[name] ?? []
  })
  try {
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`, async ({ win }) => {
      const fetchResponse = vi.fn(async () => {
        now += 5
        return new Response('{}')
      })
      win.fetch = fetchResponse
      installFirstPaintProbe(phase)
      const probe = win.__fp345 as { beginPhase: (options: typeof phase & CaptureOptions) => void }
      await testProbe({
        fetchFn: win.fetch as typeof fetch,
        beginPhase: (options) => probe.beginPhase({ ...phase, ...options }),
        setTime: (time) => { now = time },
        failNextFetch: (error) => { fetchResponse.mockRejectedValueOnce(error) },
      })
    })
  } finally {
    entries.mockRestore()
    clock.mockRestore()
  }
}

test('extracts response body sizes by fetch URL and start time and counts UTF-8 request bytes', async () => {
  await withBodySizeProbe(async ({ fetchFn, beginPhase, setTime }) => {
    await fetchFn(`${timelineUrl}?before_position=20`)
    beginPhase({ captureApiBodySizes: true })

    setTime(20)
    await fetchFn(`${timelineUrl}?before_position=20`)
    setTime(40)
    await fetchFn(`${timelineUrl}?before_position=10`)
    setTime(60)
    await fetchFn(`${timelineUrl}?before_position=20`)
    setTime(80)
    await fetchFn(authorsUrl, { method: 'POST', body: '{"name":"名"}' })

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
  }, {
    [`https://localhost${timelineUrl}?before_position=20`]: [entry(11, 850, 1_800), entry(61, 701, 1_401)],
    [`https://localhost${timelineUrl}?before_position=10`]: [entry(41, 600, 1_200)],
    [`https://localhost${authorsUrl}`]: [entry(81, 70, 148)],
  })
})

test.each([
  { setting: 'omitted', options: {} },
  { setting: 'false', options: { captureApiBodySizes: false } },
])('leaves API sizes absent when captureApiBodySizes is $setting', async ({ options }) => {
  await withBodySizeProbe(async ({ fetchFn, beginPhase }) => {
    await fetchFn(timelineUrl)
    expect((await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })).apiCalls).toStrictEqual([
      { method: 'GET', path: timelinePath, start: 10, duration: 5, status: 200 },
    ])

    beginPhase({ captureApiBodySizes: true })
    await fetchFn(timelineUrl)
    expect((await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })).apiCalls[0]).toMatchObject({
      requestBodyBytes: 0, responseEncodedBodyBytes: 120, responseDecodedBodyBytes: 420,
    })

    beginPhase(options)
    await fetchFn(timelineUrl)
    expect((await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })).apiCalls).toStrictEqual([
      { method: 'GET', path: timelinePath, start: 0, duration: 5, status: 200 },
    ])
  }, { [`https://localhost${timelineUrl}`]: [entry(11, 100, 400), entry(16, 120, 420), entry(21, 140, 440)] })
})

test('leaves cross-origin API calls unsized even when Resource Timing reports zeros', async () => {
  const url = `https://other.example${authorsUrl}`
  await withBodySizeProbe(async ({ fetchFn, beginPhase }) => {
    beginPhase({ captureApiBodySizes: true })
    await fetchFn(url, { method: 'POST', body: '{}' })

    const { apiCalls } = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
    expect(apiCalls).toStrictEqual([{ method: 'POST', path: authorsPath, start: 0, duration: 5, status: 200 }])
  }, { [url]: [entry(11, 0, 0)] })
})

test('leaves response sizes absent when multiple Resource Timing entries match one fetch', async () => {
  await withBodySizeProbe(async ({ fetchFn, beginPhase }) => {
    beginPhase({ captureApiBodySizes: true })
    await fetchFn(timelineUrl)

    const { apiCalls } = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
    expect(apiCalls).toStrictEqual([
      { method: 'GET', path: timelinePath, start: 0, duration: 5, status: 200, requestBodyBytes: 0 },
    ])
  }, { [`https://localhost${timelineUrl}`]: [entry(11, 100, 400), entry(12, 120, 420)] })
})

test('leaves request size absent for a non-string body while capturing response sizes', async () => {
  await withBodySizeProbe(async ({ fetchFn, beginPhase }) => {
    beginPhase({ captureApiBodySizes: true })
    await fetchFn(authorsUrl, { method: 'POST', body: new URLSearchParams({ name: '名' }) })

    const { apiCalls } = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
    expect(apiCalls).toStrictEqual([{
      method: 'POST', path: authorsPath, start: 0, duration: 5, status: 200,
      responseEncodedBodyBytes: 70, responseDecodedBodyBytes: 148,
    }])
  }, { [`https://localhost${authorsUrl}`]: [entry(11, 70, 148)] })
})

test('leaves response sizes absent for a rejected fetch even when a Resource Timing entry matches', async () => {
  await withBodySizeProbe(async ({ fetchFn, beginPhase, setTime, failNextFetch }) => {
    beginPhase({ captureApiBodySizes: true })
    const failure = new TypeError('Failed to fetch')
    failNextFetch(failure)
    await expect(fetchFn(timelineUrl)).rejects.toBe(failure)
    setTime(20)
    await fetchFn(timelineUrl)

    const { apiCalls } = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
    expect(apiCalls).toStrictEqual([
      { method: 'GET', path: timelinePath, start: 0, duration: 0, status: 0, requestBodyBytes: 0 },
      {
        method: 'GET', path: timelinePath, start: 10, duration: 5, status: 200, requestBodyBytes: 0,
        responseEncodedBodyBytes: 120, responseDecodedBodyBytes: 420,
      },
    ])
  }, { [`https://localhost${timelineUrl}`]: [entry(10, 100, 400), entry(21, 120, 420)] })
})

function firstVisitRun(run: number, apiCalls: ScenarioApiCall[], failureReason?: string) {
  return classifyChannelFirstVisitRun({
    run, apiCalls, failureReason, targetChannelMatched: true, timelineVisibleMs: 40, timelinePaintedMs: 45, firstNamedRowMs: 60,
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

test('excludes invalid runs from endpoint run counts and all API body size percentiles', () => {
  const valid = firstVisitRun(1, [
    sizedTimeline,
    { ...authors, requestBodyBytes: 10, responseEncodedBodyBytes: 25, responseDecodedBodyBytes: 80 },
  ])
  const invalid = firstVisitRun(2, [
    { ...timeline, requestBodyBytes: 50, responseEncodedBodyBytes: 1_000, responseDecodedBodyBytes: 4_000 },
    { ...authors, requestBodyBytes: 100, responseEncodedBodyBytes: 250, responseDecodedBodyBytes: 800 },
  ], 'timeout_30s')
  expect(invalid).toMatchObject({
    valid: false, invalidReason: 'timeout_30s',
    timelineAndAuthorsBodyBytes: { requestBodyBytes: 150, responseEncodedBodyBytes: 1_250, responseDecodedBodyBytes: 4_800 },
  })

  const summary = summarizeChannelFirstVisitCell(network, [valid, invalid])
  expect(summary).toMatchObject({ validRuns: 1, invalidRuns: 1 })
  expect(summary.apiBodyBytes).toEqual(summarizeChannelFirstVisitCell(network, [valid]).apiBodyBytes)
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
