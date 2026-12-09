import type { StartupCell } from './first-paint-startup-plan.ts'
import { navigationRequestRecords, type StartupRequestRecord } from './first-paint-startup-request-records.ts'
import { nearestRank } from './measure-stats.ts'

type Interval = { start: number; end: number }

function intervalTotals(intervals: Interval[]) {
  let sumMs = 0
  let unionMs = 0
  let previousEnd = -Infinity
  for (const { start, end } of intervals.sort((a, b) => a.start - b.start)) {
    sumMs += end - start
    unionMs += Math.max(0, end - Math.max(start, previousEnd))
    previousEnd = Math.max(previousEnd, end)
  }
  return { sumMs, unionMs, overlapMs: sumMs - unionMs }
}

function interval({ dispatchMs, upstreamEndMs }: StartupRequestRecord): Interval[] {
  return dispatchMs !== null && upstreamEndMs !== null && upstreamEndMs >= dispatchMs ?
    [{ start: dispatchMs, end: upstreamEndMs }] : []
}

function sumComplete(values: (number | null)[]) {
  return values.every((value) => value !== null) ? values.reduce((sum, value) => sum + value, 0) : null
}

function stats(values: (number | null)[]) {
  const measured = values.filter((value): value is number => value !== null)
  return { observed: measured.length, p50: measured.length ? nearestRank(measured, 50) : null,
    p95: measured.length ? nearestRank(measured, 95) : null }
}

function byteSummary(requests: StartupRequestRecord[], key: 'upstreamBodyBytes' | 'downstreamBodyBytes') {
  const bytes = requests.map((request) => request[key])
  const percentiles = stats(bytes)
  return { ...percentiles, total: percentiles.observed ? bytes.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null }
}

function endpointGroups(requests: StartupRequestRecord[]) {
  const groups = new Map<string, StartupRequestRecord[]>()
  for (const request of requests) {
    const group = groups.get(request.pathClass) ?? []
    group.push(request)
    groups.set(request.pathClass, group)
  }
  return [...groups]
}

function endpointBytes(requests: StartupRequestRecord[]) {
  const totals = (bytes: (number | null)[]) => {
    const present = bytes.filter((value) => value !== null)
    return present.length ? present.reduce((sum, value) => sum + value, 0) : null
  }
  return Object.fromEntries(endpointGroups(requests).map(([pathClass, rows]) => [pathClass, {
    upstream: totals(rows.map(({ upstreamBodyBytes }) => upstreamBodyBytes)),
    downstream: totals(rows.map(({ downstreamBodyBytes }) => downstreamBodyBytes)),
  }]))
}

const elapsed = (start: number | null, end: number | null) =>
  start === null || end === null || end < start ? null : end - start

function phases({
  dispatchMs, socketAssignedMs, tcpConnectedMs, tlsConnectedMs, requestFlushedMs,
  upstreamHeadersMs: headers, upstreamFirstDataMs: first, upstreamLastDataMs: last, upstreamEndMs: end,
  downstreamHeadersMs, downstreamEndMs, downstreamBlockedSinceMs, downstreamDrainWaitMs,
}: StartupRequestRecord) {
  return {
    dispatchToSocket: elapsed(dispatchMs, socketAssignedMs),
    socketToTcp: elapsed(socketAssignedMs, tcpConnectedMs), tcpToTls: elapsed(tcpConnectedMs, tlsConnectedMs),
    dispatchToFlush: elapsed(dispatchMs, requestFlushedMs), flushToHeaders: elapsed(requestFlushedMs, headers),
    dispatchToHeaders: elapsed(dispatchMs, headers), headersToFirstData: elapsed(headers, first),
    firstToLastData: elapsed(first, last), lastDataToEnd: elapsed(last, end),
    headersToEnd: elapsed(headers, end), downstreamHeadersToEnd: elapsed(downstreamHeadersMs, downstreamEndMs),
    downstreamDrainWait: downstreamBlockedSinceMs === null ? downstreamDrainWaitMs : null,
  }
}

function endpoints(requests: StartupRequestRecord[]) {
  return Object.fromEntries(endpointGroups(requests).map(([pathClass, rows]) => {
    const splits = rows.map(phases)
    const keys = Object.keys(splits[0]) as (keyof typeof splits[number])[]
    return [pathClass, {
      requests: rows.length,
      upstreamBodyBytes: byteSummary(rows, 'upstreamBodyBytes'),
      downstreamBodyBytes: byteSummary(rows, 'downstreamBodyBytes'),
      phasesMs: Object.fromEntries(keys.map((key) => [key, stats(splits.map((split) => split[key]))])),
      appHandlerMs: stats(rows.map((row) => row.appHandler.durationMs)),
      ambiguousAppHandlers: rows.filter((row) => row.appHandler.coverage === 'ambiguous').length,
    }]
  }))
}

function responsePhaseTotals(rows: StartupRequestRecord[]) {
  return {
    dispatchToHeadersMs: rows.length ? sumComplete(rows.map((row) => elapsed(row.dispatchMs, row.upstreamHeadersMs))) : null,
    headersToEndMs: rows.length ? sumComplete(rows.map((row) => elapsed(row.upstreamHeadersMs, row.upstreamEndMs))) : null,
  }
}

export function summarizeStartupRequestTraces(cell: StartupCell, runs: Parameters<typeof navigationRequestRecords>[1][]) {
  const navigations = runs.map((run, index) => {
    const { c7, requests, ...navigation } = navigationRequestRecords(cell, run, index)
    const streamed = requests.filter(({ dispatchMs, upgrade, status }) => dispatchMs !== null && !(upgrade && status === 101))
    const completed = streamed.flatMap((request) => interval(request).map((window) => ({ request, window })))
    const intervals = completed.map(({ window }) => window)
    const selected = c7?.flatMap(({ requestIndex }) => requestIndex === null ? [] : [requests[requestIndex]]) ?? []
    const selectedIntervals = selected.flatMap(interval)
    const sumMs = c7 === null ? null : sumComplete(c7.map(({ durationMs }) => durationMs))
    const c7Totals = sumMs !== null && selectedIntervals.length === c7?.length ? intervalTotals(selectedIntervals) : null
    return { ...navigation, requests, endpointBytes: endpointBytes(requests),
      upstream: {
        dispatched: streamed.length, completed: intervals.length,
        ...(intervals.length ? intervalTotals(intervals) : { sumMs: null, unionMs: null, overlapMs: null }),
        ...responsePhaseTotals(completed.map(({ request }) => request)),
      },
      c7: c7 === null ? null : {
        inputs: c7,
        sumMs,
        unionMs: c7Totals?.unionMs ?? null, overlapMs: c7Totals?.overlapMs ?? null,
        ...responsePhaseTotals(sumMs === null ? [] : selected),
        endpointBytes: endpointBytes(selected),
      },
    }
  })
  const c7 = navigations.flatMap((navigation) => navigation.c7 ? [navigation.c7] : [])
  const totals = (rows: (typeof navigations[number]['upstream'] | NonNullable<typeof navigations[number]['c7']>)[]) => ({
    sumMs: stats(rows.map((row) => row.sumMs)),
    unionMs: stats(rows.map((row) => row.unionMs)),
    overlapMs: stats(rows.map((row) => row.overlapMs)),
    dispatchToHeadersMs: stats(rows.map((row) => row.dispatchToHeadersMs)),
    headersToEndMs: stats(rows.map((row) => row.headersToEndMs)),
  })
  return {
    navigations,
    upstream: totals(navigations.map((row) => row.upstream)),
    endpoints: endpoints(navigations.flatMap((row) => row.requests)),
    c7: c7.length ? {
      ...totals(c7),
      endpoints: endpoints(navigations.flatMap(({ c7, requests }) => c7?.inputs.flatMap(({ requestIndex }) =>
        requestIndex === null ? [] : [requests[requestIndex]]) ?? [])),
    } : null,
  }
}
