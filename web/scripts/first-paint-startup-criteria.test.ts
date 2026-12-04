import { expect, it } from 'vitest'
import { compareStartupUpstreamMs, countStartupReads, parallelInitialReads, startupReadCountsPass, sumStartupUpstreamMs } from './first-paint-startup-criteria.ts'
import type { ProxyRequest } from './first-paint-startup-fault.ts'
import { CHANNEL_READ_MARK, followupEnd, STARTUP_LIST_SUPERSEDED, STARTUP_LIST_VISIBLE, STARTUP_SOCKET_READY, STARTUP_TIMELINE_REREAD,
  startupObservation, type ObservedRead, type StartupMark } from './first-paint-startup-observation.ts'

const org = '/api/v1/orgs/a'
const list = `${org}/startup?timeline=false`
const t = `${org}/initial-timeline`
const channels = `${org}/channels`
const allZero = { channelsFallback: 0, abortedL: 0, timelineRereads: 0, postReadyReconcile: 0 }
const mark = (name: string, atMs: number, id: string | null = null, reasons: string[] = []): StartupMark =>
  ({ name, atMs, id, reasons })
const read = (path: string, startMs: number, readId: string | null = null, endMs: number | null = startMs + 20): ObservedRead =>
  ({ path, startMs, readId, endMs, headersMs: endMs === null ? null : endMs - 1, abortedMs: null })

it('counts fallback, an aborted L, a generation reread and two post-Ready A11 list reads', () => {
  const observation = startupObservation('A′', 500, [
    mark(CHANNEL_READ_MARK, 15, 'ch-1', ['initial', 'startup-list']),
    mark(STARTUP_LIST_SUPERSEDED, 100, 'ch-1', ['superseded']),
    mark(CHANNEL_READ_MARK, 110, 'ch-2', ['initial', 'startup-fallback']),
    mark(STARTUP_TIMELINE_REREAD, 119, null, ['generation-mismatch']),
    mark(CHANNEL_READ_MARK, 122, 'ch-3', ['reconcile']),
    mark(STARTUP_SOCKET_READY, 200),
    mark(CHANNEL_READ_MARK, 210, 'ch-4', ['reconcile', 'notice']),
    mark(CHANNEL_READ_MARK, 220, 'ch-5', ['reconcile']),
    mark(CHANNEL_READ_MARK, 225, 'ch-6', ['reconcile']),
    mark(CHANNEL_READ_MARK, 505, 'ch-7', ['reconcile']),
  ], [
    { ...read(list, 16, 'ch-1', null), abortedMs: 100 }, read(t, 18), read(channels, 111, 'ch-2'),
    read(`${t}?history_generation=g`, 120), read(channels, 123, 'ch-3'), read(channels, 211, 'ch-4'),
    read(channels, 221, 'ch-5'), read(`${channels}?archived=true`, 226, 'ch-6'), read(channels, 506, 'ch-7'),
  ])
  expect(countStartupReads(observation, 'A′')).toEqual({
    channelsFallback: 1, abortedL: 1, timelineRereads: 1, postReadyReconcile: 2,
  })
})

it.each([
  [{}, true], [{ postReadyReconcile: 1 }, true], [{ postReadyReconcile: 2 }, false],
  [{ channelsFallback: 1 }, false], [{ abortedL: 1 }, false], [{ timelineRereads: 1 }, false],
])('judges each C6 count independently (%j)', (counts, met) => {
  expect(startupReadCountsPass({ ...allZero, ...counts })).toBe(met)
})

it('ends observation only after all three events, bounded by twelve seconds from Timeline visible', () => {
  const marks = [mark(STARTUP_LIST_VISIBLE, 250), mark(STARTUP_SOCKET_READY, 300), mark(CHANNEL_READ_MARK, 500, 'ch-1', ['reconcile'])]
  expect(followupEnd(100, startupObservation('A′', 12_100, marks, [read(channels, 501, 'ch-1')]))).toBe(521)
  expect(followupEnd(100, startupObservation('A′', 12_100, marks, [read(channels, 501, 'ch-1', null)]))).toBe(12_100)
  expect(followupEnd(100, startupObservation('A′', 12_100, marks.slice(1), [read(channels, 501, 'ch-1')]))).toBe(12_100)
  expect(followupEnd(700, startupObservation('A′', 12_700, marks, [read(channels, 501, 'ch-1')]))).toBe(700)
})

it('requires browser issuance of both L and T before either receives a response', () => {
  const overlap = startupObservation('A′', 100, [], [read(list, 10), read(t, 25)])
  expect(parallelInitialReads(overlap)).toBe(true)
  expect(parallelInitialReads(startupObservation('A′', 100, [], [read(list, 10), read(t, 30)]))).toBe(false)
  expect(parallelInitialReads(startupObservation('A′', 100, [], [read(t, 25)]))).toBe(false)
})

function proxy(path: string, startAt: number, upstreamMs: number): ProxyRequest {
  const end = startAt + upstreamMs
  return { path, method: 'GET', upgrade: false, startAt, headersAt: end, bodyEndAt: end,
    upstreamMs, endAt: end, proxyMs: upstreamMs, status: 200, outcome: 'response', error: null }
}

it('sums only the first Org membership read plus L and T or combined Startup from the proxy', () => {
  const observation = startupObservation('A′', 100, [mark(STARTUP_SOCKET_READY, 40)], [])
  const common = [
    proxy('/api/v1/me', 1_001, 88), proxy('/api/v1/orgs/other/me', 1_002, 89),
    proxy(`${org}/me`, 1_002, 3), proxy(`${org}/me`, 1_045, 90), proxy(channels, 1_051, 91),
  ]
  const staged = [...common, proxy(list, 1_003, 4), proxy(t, 1_003, 5), proxy(`${t}?history_generation=g`, 1_012, 9)]
  expect(sumStartupUpstreamMs(staged, 1_000, observation, 'A′')).toBe(12)
  expect(sumStartupUpstreamMs([...common, proxy(`${org}/startup?channel_id=c`, 1_003, 11)], 1_000, observation, 'A')).toBe(14)
  expect(sumStartupUpstreamMs(staged.filter(({ path }) => path !== t), 1_000, observation, 'A′')).toBeNull()
  expect(sumStartupUpstreamMs(staged.filter(({ startAt }) => startAt !== 1_002), 1_000, observation, 'A′')).toBeNull()
  staged[5].upstreamMs = null
  expect(sumStartupUpstreamMs(staged, 1_000, observation, 'A′')).toBeNull()
})

it.each([
  [10, 13, 13, 'MET'], [10, 13.01, 13, 'NOT MET'], [40, 44, 44, 'MET'], [40, 44.01, 44, 'NOT MET'],
  [10, null, 13, 'NOT EVALUATED'],
])('compares nearest-rank medians of navigation sums using both C7 bound branches', (a, staged, bound, verdict) => {
  expect(compareStartupUpstreamMs([1, staged, 90], [2, a, 87], 3)).toMatchObject({
    metric: 'proxy upstream time', combinedP50: a, bound, verdict,
  })
})
