import { nearestRank } from './measure-stats.ts'
import { isInitialTimelineRequest, isListRequest, isStartupRequest, type ProxyRequest } from './first-paint-startup-fault.ts'
import { isChannelsRead, STARTUP_LIST_SUPERSEDED, STARTUP_TIMELINE_REREAD, type StartupObservation } from './first-paint-startup-observation.ts'
import { timelineEndpoint } from './first-paint-startup-timeline-evidence.ts'
import { isStagedArm, type StartupArm } from './first-paint-startup-plan.ts'

export function countStartupReads(observation: StartupObservation, arm: StartupArm) {
  const { requests, marks } = observation
  return {
    channelsFallback: requests.filter(({ path, reasons }) => isChannelsRead(path) &&
      (reasons.includes('startup-fallback') || (arm === 'A' && reasons.includes('initial')))).length,
    abortedL: requests.filter(({ path, abortedMs, readId }) => isListRequest(path, 'GET') &&
      (abortedMs !== null || (readId !== null && marks.some(({ name, id }) => name === STARTUP_LIST_SUPERSEDED && id === readId)))).length,
    timelineRereads: Math.max(0, requests.filter(({ path }) => isInitialTimelineRequest(path, 'GET')).length - 1,
      marks.filter(({ name }) => name === STARTUP_TIMELINE_REREAD).length),
    postReadyReconcile: requests.filter(({ postReadyReconcile }) => postReadyReconcile).length,
  }
}

export function countTimelineStarts(observation: StartupObservation) {
  const initial = observation.requests.filter(({ path }) => isInitialTimelineRequest(path, 'GET'))
  const ordinary = observation.requests.filter(({ path }) => timelineEndpoint(path) === 'timeline')
  return {
    initialTimelineStarts: initial.length,
    graceTimelineStarts: initial.filter(({ timeline }) => timeline?.reason === 'headers-grace').length,
    generationTimelineStarts: initial.filter(({ reasons }) => reasons.includes('generation-mismatch')).length,
    ordinaryTimelineStarts: ordinary.length,
    untaggedOrdinaryTimelineStarts: ordinary.filter(({ timeline }) => !timeline).length,
  }
}

export type StartupReadCounts = ReturnType<typeof countStartupReads>

export function startupReadCountsPass(counts: StartupReadCounts) {
  return counts.channelsFallback === 0 && counts.abortedL === 0 && counts.timelineRereads === 0 && counts.postReadyReconcile <= 1
}

export function parallelInitialReads(observation: StartupObservation) {
  const list = observation.requests.find(({ path }) => isListRequest(path, 'GET'))
  const timeline = observation.requests.find(({ path }) => isInitialTimelineRequest(path, 'GET'))
  return !!list && !!timeline && Math.max(list.startMs, timeline.startMs) <
    Math.min(list.headersMs ?? Infinity, timeline.headersMs ?? Infinity, list.abortedMs ?? Infinity,
      timeline.abortedMs ?? Infinity, list.endMs ?? Infinity, timeline.endMs ?? Infinity)
}

export function selectStartupUpstreamReads(
  proxyRequests: ProxyRequest[], timeOrigin: number, observation: StartupObservation, arm: 'A' | 'A′' | 'A″',
) {
  const cutoff = timeOrigin + observation.cutoffMs
  const beforeReady = observation.socketReadyMs === null ? cutoff : timeOrigin + observation.socketReadyMs
  const early = proxyRequests.filter(({ startAt }) => startAt <= cutoff)
  const startup = early.find(({ path, method }) =>
    arm === 'A' ? isStartupRequest(path, method) && !isListRequest(path, method) : isListRequest(path, method))
  if (!startup) return arm === 'A' ? [undefined, undefined] : [undefined, undefined, undefined]
  const org = startup.path.split('/')[4]
  const me = early.find(({ path, method, startAt }) =>
    method === 'GET' && path === `/api/v1/orgs/${org}/me` && startAt < beforeReady)
  const reads = [me, startup]
  if (isStagedArm(arm)) reads.push(early.find(({ path, method }) => isInitialTimelineRequest(path, method) &&
    path.split('/')[4] === org && !new URL(path, 'https://localhost').searchParams.has('history_generation')))
  return reads
}

export function startupUpstreamDuration(read: ProxyRequest | undefined, cutoff: number) {
  if (!read || read.endAt === null || read.endAt > cutoff || read.upstreamMs === null ||
      read.outcome !== 'response' || read.status !== 200 || !Number.isFinite(read.upstreamMs) || read.upstreamMs < 0) return null
  return read.upstreamMs
}

export function sumStartupUpstreamMs(
  proxyRequests: ProxyRequest[], timeOrigin: number, observation: StartupObservation, arm: 'A' | 'A′' | 'A″',
) {
  const cutoff = timeOrigin + observation.cutoffMs
  const reads = selectStartupUpstreamReads(proxyRequests, timeOrigin, observation, arm)
  let sum = 0
  for (const read of reads) {
    const duration = startupUpstreamDuration(read, cutoff)
    if (duration === null) return null
    sum += duration
  }
  return sum
}

export function compareStartupUpstreamMs(actual: (number | null)[], baseline: (number | null)[], target: number) {
  function p50(values: (number | null)[]) {
    return values.length === target && values.every((ms): ms is number => ms !== null)
      ? nearestRank(values, 50) : null
  }
  const stagedP50 = p50(actual)
  const combinedP50 = p50(baseline)
  const bound = combinedP50 === null ? null : Math.max(combinedP50 * 1.10, combinedP50 + 3)
  return { metric: 'proxy upstream time', stagedP50, combinedP50, bound,
    verdict: (stagedP50 === null || bound === null ? 'NOT EVALUATED' : stagedP50 <= bound ? 'MET' : 'NOT MET') as
      'NOT EVALUATED' | 'MET' | 'NOT MET' }
}
