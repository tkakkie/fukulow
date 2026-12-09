import { selectStartupUpstreamReads, startupUpstreamDuration } from './first-paint-startup-criteria.ts'
import { diagnosticMethod } from './first-paint-startup-diag-redact.ts'
import type { ProxyRequest } from './first-paint-startup-fault.ts'
import type { StartupObservation } from './first-paint-startup-observation.ts'
import type { StartupCell } from './first-paint-startup-plan.ts'
import { startupCellId } from './first-paint-startup-plan.ts'
import { safeStartupEncoding } from './first-paint-startup-proxy-timing.ts'

type Navigation = {
  run: number
  interleaveIndex?: number
  timeOrigin: number
  capMs: number
  observation: StartupObservation | null
  proxyRequests: ProxyRequest[]
  injections?: { requestIndex: number }[]
}

const orgEndpoints = new Set([
  'me', 'channels', 'sections', 'members', 'message-authors', 'dms', 'dm-list', 'dm-changes', 'sync', 'topics', 'ws',
])

export function startupRequestPathClass(raw: string) {
  let url: URL
  try { url = new URL(raw, 'https://localhost') } catch { return '/other' }
  const path = url.pathname
  if (path === '/' || path === '/api/v1/me' || path === '/api/v1/health') return path
  if (/^\/o\/[^/]+\/c\/[^/]+$/.test(path)) return '/o/:org/c/:channel'
  const asset = /^\/assets\/[^/]+\.(js|css|wasm)$/.exec(path)
  if (asset) return `/assets/*.${asset[1]}`
  const org = /^\/api\/v1\/orgs\/[^/]+\/(.+)$/.exec(path)
  if (!org) return '/other'
  const endpoint = org[1]
  const base = '/api/v1/orgs/:org'
  if (endpoint === 'startup') return `${base}/startup${url.searchParams.get('timeline') === 'false' ? '?timeline=false' : ''}`
  if (endpoint === 'initial-timeline') {
    return `${base}/initial-timeline${url.searchParams.has('history_generation') ? '?history_generation=present' : ''}`
  }
  if (orgEndpoints.has(endpoint)) return `${base}/${endpoint}`
  if (endpoint === 'dms/changes') return `${base}/dms/changes`
  const channel = /^channels\/[^/]+\/(timeline|sync|events|read|messages|members|topics)$/.exec(endpoint)
  return channel ? `${base}/channels/:channel/${channel[1]}` : `${base}/other`
}

function requestRecord(request: ProxyRequest, timeOrigin: number, hasInjection: boolean, index: number) {
  const { timing, transfer } = request
  const relative = (at: number | null | undefined) => at == null ? null : at - timeOrigin
  const dispatchMs = relative(transfer?.upstreamDispatchAt)
  const headersMs = timing ? relative(timing.upstreamHeadersAt) :
    dispatchMs !== null && !hasInjection ? relative(request.headersAt) : null
  const upstreamEndMs = relative(transfer?.upstreamCompleteAt)
  const headersSource = headersMs === null ? null : timing ? 'upstream' : 'proxy-write'
  const upstreamFirstDataMs = relative(timing?.upstreamFirstDataAt)
  const upstreamLastDataMs = relative(timing?.upstreamLastDataAt)
  const socketAssignedMs = relative(timing?.socketAssignedAt)
  const tcpConnectedMs = relative(timing?.tcpConnectedAt)
  const tlsConnectedMs = relative(timing?.tlsConnectedAt)
  const requestFlushedMs = relative(timing?.requestFlushedAt)
  const downstreamHeadersMs = relative(request.headersAt)
  const downstreamEndMs = relative(request.bodyEndAt)
  const handler = timing?.appHandler
  return {
    index, pathClass: startupRequestPathClass(request.path), method: diagnosticMethod(request.method),
    status: request.status, outcome: request.outcome, upgrade: request.upgrade, injected: hasInjection,
    arrivalMs: relative(request.startAt), endMs: relative(request.endAt),
    dispatchMs, upstreamHeadersMs: headersMs, upstreamHeadersSource: headersSource,
    upstreamFirstDataMs, upstreamLastDataMs, upstreamEndMs,
    downstreamHeadersMs, downstreamFirstDataMs: relative(timing?.downstreamFirstDataAt),
    downstreamLastDataMs: relative(timing?.downstreamLastDataAt), downstreamEndMs,
    downstreamBlockedSinceMs: relative(timing?.downstreamBlockedAt),
    downstreamDrainWaitMs: timing?.downstreamDrainWaitMs ?? null,
    upstreamBodyBytes: transfer?.upstreamBodyBytes ?? null, downstreamBodyBytes: transfer?.downstreamBodyBytes ?? null,
    upstreamStatus: timing?.upstreamStatus ?? null, encoding: safeStartupEncoding(timing?.encoding),
    downstreamConnection: timing?.downstreamConnection ?? null, downstreamReused: timing?.downstreamReused ?? null,
    upstreamSocket: timing?.upstreamSocket ?? null, upstreamReused: timing?.upstreamReused ?? null,
    socketAssignedMs, tcpConnectedMs, tlsConnectedMs, requestFlushedMs,
    appHandler: handler?.coverage === 'measured' ?
      { coverage: 'measured' as const, durationMs: handler.durationMs } :
      { coverage: handler?.coverage ?? 'unavailable', durationMs: null },
  }
}

export type StartupRequestRecord = ReturnType<typeof requestRecord>

export function navigationRequestRecords(cell: StartupCell, run: Navigation, index: number) {
  const { observation, proxyRequests, timeOrigin } = run
  const cutoffMs = observation?.cutoffMs ?? run.capMs
  const cutoff = timeOrigin + cutoffMs
  const injected = new Set(run.injections?.map(({ requestIndex }) => requestIndex))
  const requests = proxyRequests.map((request, i) => requestRecord(request, timeOrigin, injected.has(i), i))
  const selected = cell.arm === 'B' || cell.condition !== 'F0' || !observation ? null :
    selectStartupUpstreamReads(proxyRequests, timeOrigin, observation, cell.arm)
  const c7 = selected?.map((request) => ({
    requestIndex: request ? proxyRequests.indexOf(request) : null,
    durationMs: startupUpstreamDuration(request, cutoff),
  })) ?? null
  return { arm: cell.arm, cell: startupCellId(cell), navigation: index + 1, attempt: run.run,
    interleaveIndex: run.interleaveIndex ?? null, timeOrigin, cutoffMs, requests, c7 }
}
