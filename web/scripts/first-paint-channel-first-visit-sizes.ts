import { firstPaintPercentile } from './measure-stats.ts'

export type ApiBodyBytes = {
  requestBodyBytes?: number
  responseEncodedBodyBytes?: number
  responseDecodedBodyBytes?: number
}

type ApiCallWithBodyBytes = ApiBodyBytes & { method: string; path: string }
type BodyBytePercentiles = { p50: number; p95: number } | null
type BodyByteSummary = Record<keyof ApiBodyBytes, BodyBytePercentiles>
type EndpointBodyByteSummary = BodyByteSummary & { runCount: number }
type FirstVisitBodyByteRun = {
  apiCalls: readonly ApiCallWithBodyBytes[]
  timelineAndAuthorsBodyBytes?: ApiBodyBytes
}

export type FirstVisitBodyByteSummary = {
  timeline: EndpointBodyByteSummary
  messageAuthors: EndpointBodyByteSummary
  timelineAndAuthors: BodyByteSummary
}

export function isFirstVisitTimelineCall(call: ApiCallWithBodyBytes): boolean {
  return call.method === 'GET' && call.path === '/api/v1/orgs/{org}/channels/{channel}/timeline'
}

export function isFirstVisitMessageAuthorsCall(call: ApiCallWithBodyBytes): boolean {
  return call.method === 'POST' && call.path === '/api/v1/orgs/{org}/message-authors'
}

export function totalFirstVisitBodyBytes(apiCalls: readonly ApiCallWithBodyBytes[]): ApiBodyBytes | undefined {
  const calls = apiCalls.filter((call) => isFirstVisitTimelineCall(call) || isFirstVisitMessageAuthorsCall(call))
  const total: ApiBodyBytes = {}
  for (const key of ['requestBodyBytes', 'responseEncodedBodyBytes', 'responseDecodedBodyBytes'] as const) {
    const sizes = calls.map((call) => call[key])
    // A skipped lookup adds zero bytes. A call with unknown size leaves that total unknown.
    if (sizes.length > 0 && sizes.every((size) => size !== undefined)) {
      total[key] = sizes.reduce((sum, size) => sum + size, 0)
    }
  }
  return Object.keys(total).length > 0 ? total : undefined
}

function summarizeBodyBytes(samples: readonly ApiBodyBytes[]): BodyByteSummary {
  const percentiles = (key: keyof ApiBodyBytes): BodyBytePercentiles => {
    const sizes = samples.map((sample) => sample[key]).filter((size) => size !== undefined)
    return sizes.length === 0 ? null : {
      p50: firstPaintPercentile(sizes, 50),
      p95: firstPaintPercentile(sizes, 95),
    }
  }
  return {
    requestBodyBytes: percentiles('requestBodyBytes'),
    responseEncodedBodyBytes: percentiles('responseEncodedBodyBytes'),
    responseDecodedBodyBytes: percentiles('responseDecodedBodyBytes'),
  }
}

export function summarizeFirstVisitBodyBytes(runs: readonly FirstVisitBodyByteRun[]): FirstVisitBodyByteSummary {
  const summarizeEndpoint = (matches: (call: ApiCallWithBodyBytes) => boolean): EndpointBodyByteSummary => {
    const callsByRun = runs.map((run) => run.apiCalls.filter(matches))
    return {
      runCount: callsByRun.filter((calls) => calls.length > 0).length,
      ...summarizeBodyBytes(callsByRun.flat()),
    }
  }
  return {
    timeline: summarizeEndpoint(isFirstVisitTimelineCall),
    messageAuthors: summarizeEndpoint(isFirstVisitMessageAuthorsCall),
    timelineAndAuthors: summarizeBodyBytes(runs.flatMap((run) =>
      run.timelineAndAuthorsBodyBytes ? [run.timelineAndAuthorsBodyBytes] : [],
    )),
  }
}
