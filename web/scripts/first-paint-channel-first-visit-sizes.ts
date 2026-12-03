import { firstPaintPercentile } from './measure-stats.ts'

export type ApiBodyBytes = {
  requestBodyBytes?: number | null
  responseEncodedBodyBytes?: number | null
  responseDecodedBodyBytes?: number | null
}

export const bodyByteFields = ['requestBodyBytes', 'responseEncodedBodyBytes', 'responseDecodedBodyBytes'] as const
type BodyByteField = typeof bodyByteFields[number]
type ApiEndpoint = { method: string; path: string }
export type ApiCallWithBodyBytes = ApiBodyBytes & ApiEndpoint
type BodyBytePercentiles = { p50: number; p95: number } | null
type BodyByteSummary = Record<BodyByteField, BodyBytePercentiles> & {
  missingRuns: Record<BodyByteField, { count: number; runIndices: number[] }>
}
type EndpointBodyByteSummary = BodyByteSummary & { runCount: number }
export type FirstVisitBodyByteRun = {
  run: number
  apiCalls: readonly ApiCallWithBodyBytes[]
  timelineAndAuthorsBodyBytes?: ApiBodyBytes | null
}

export type FirstVisitBodyByteSummary = {
  timeline: EndpointBodyByteSummary
  messageAuthors: EndpointBodyByteSummary
  timelineAndAuthors: BodyByteSummary
}

export function isFirstVisitTimelineCall(call: ApiEndpoint): boolean {
  return call.method === 'GET' && call.path === '/api/v1/orgs/{org}/channels/{channel}/timeline'
}

export function isFirstVisitMessageAuthorsCall(call: ApiEndpoint): boolean {
  return call.method === 'POST' && call.path === '/api/v1/orgs/{org}/message-authors'
}

export function isBodyByteSize(size: unknown): size is number {
  return typeof size === 'number' && Number.isSafeInteger(size) && size >= 0
}

export function totalFirstVisitBodyBytes(apiCalls: readonly ApiCallWithBodyBytes[]): ApiBodyBytes | undefined {
  if (!apiCalls.some(isFirstVisitTimelineCall)) return undefined
  const calls = apiCalls.filter((call) => isFirstVisitTimelineCall(call) || isFirstVisitMessageAuthorsCall(call))
  const total: ApiBodyBytes = {}
  for (const key of bodyByteFields) {
    const sizes = calls.map((call) => call[key])
    // A skipped lookup adds zero bytes. A call with unknown size leaves that total unknown.
    if (sizes.every(isBodyByteSize)) {
      total[key] = sizes.reduce((sum, size) => sum + size, 0)
    }
  }
  return Object.keys(total).length > 0 ? total : undefined
}

function summarizeBodyBytes(samples: readonly { run: number; calls: readonly ApiBodyBytes[] }[]): BodyByteSummary {
  const summarize = (key: BodyByteField) => {
    const sizes: number[] = []
    const runIndices: number[] = []
    for (const { run, calls } of samples) {
      const runSizes = calls.map((call) => call[key])
      if (runSizes.length === 0 || !runSizes.every(isBodyByteSize)) runIndices.push(run)
      else sizes.push(...runSizes)
    }
    const percentiles: BodyBytePercentiles = runIndices.length > 0 || sizes.length === 0 ? null : {
      p50: firstPaintPercentile(sizes, 50),
      p95: firstPaintPercentile(sizes, 95),
    }
    return { percentiles, missing: { count: runIndices.length, runIndices } }
  }
  const request = summarize('requestBodyBytes')
  const encoded = summarize('responseEncodedBodyBytes')
  const decoded = summarize('responseDecodedBodyBytes')
  return {
    requestBodyBytes: request.percentiles,
    responseEncodedBodyBytes: encoded.percentiles,
    responseDecodedBodyBytes: decoded.percentiles,
    missingRuns: {
      requestBodyBytes: request.missing,
      responseEncodedBodyBytes: encoded.missing,
      responseDecodedBodyBytes: decoded.missing,
    },
  }
}

export function summarizeFirstVisitBodyBytes(runs: readonly FirstVisitBodyByteRun[]): FirstVisitBodyByteSummary {
  const summarizeEndpoint = (matches: (call: ApiEndpoint) => boolean, required: boolean): EndpointBodyByteSummary => {
    const callsByRun = runs.map(({ run, apiCalls }) => ({ run, calls: apiCalls.filter(matches) }))
    const withCalls = callsByRun.filter(({ calls }) => calls.length > 0)
    return {
      runCount: withCalls.length,
      // Endpoint percentiles use calls. A skipped lookup only contributes to the per-run total.
      ...summarizeBodyBytes(required ? callsByRun : withCalls),
    }
  }
  return {
    timeline: summarizeEndpoint(isFirstVisitTimelineCall, true),
    messageAuthors: summarizeEndpoint(isFirstVisitMessageAuthorsCall, false),
    timelineAndAuthors: summarizeBodyBytes(runs.map(({ run, timelineAndAuthorsBodyBytes }) => ({
      run,
      calls: timelineAndAuthorsBodyBytes ? [timelineAndAuthorsBodyBytes] : [],
    }))),
  }
}

export function formatFirstVisitBodyBytesMarkdown(cellKey: string, summary: FirstVisitBodyByteSummary): string {
  const row = (endpoint: string, runs: number | string, sizes: BodyByteSummary) => {
    const fields = bodyByteFields.map((key) => {
      const { count } = sizes.missingRuns[key]
      const bytes = sizes[key]
      if (count > 0) return `Missing in ${count} ${count === 1 ? 'run' : 'runs'}`
      return bytes === null ? '—' : `${bytes.p50} / ${bytes.p95}`
    })
    return `| ${[endpoint, runs, ...fields].join(' | ')} |`
  }
  return [
    `### ${cellKey.replaceAll('|', ' · ')}`,
    '',
    '| Body bytes (p50 / p95, valid runs) | Runs with calls | Request | Encoded response | Decoded response |',
    '| --- | ---: | ---: | ---: | ---: |',
    row('Timeline', summary.timeline.runCount, summary.timeline),
    row('message-authors', summary.messageAuthors.runCount, summary.messageAuthors),
    row('Per-run total', '—', summary.timelineAndAuthors),
  ].join('\n')
}
