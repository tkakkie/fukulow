import type { CDPSession, Page, Request } from '@playwright/test'
import { isStartupRequest, startupNow as now, type ProxyEvidence } from './first-paint-startup-fault.ts'
import { listAndTimelineRead, readinessRead } from './first-paint-startup-observation.ts'
import { classifyStartupPath, type StartupFetch } from './first-paint-startup-path.ts'

import { timelineTag, type TimelineTag } from './first-paint-startup-timeline-evidence.ts'

export type StartupReadAbort = { path: string; method: string; atMs: number; requestId?: string | null }

const readTimelineTag = (request: Request, path: string) => timelineTag(path, (name) => request.headers()[name])
const sameRead = (first: string | null | undefined, second: string | null | undefined) => (first ?? null) === (second ?? null)

function proxyMatch(proxy: ProxyEvidence['proxyRequests'][number], path: string, method: string, timeline: TimelineTag | null) {
  return proxy.path === path && proxy.method === method && sameRead(proxy.timeline?.requestId, timeline?.requestId)
}

const requestPath = (request: Request) => {
  const url = new URL(request.url())
  return url.pathname + url.search
}

function startupRead(path: string, method: string) {
  const match = /^\/api\/v1\/orgs\/[^/]+\/(startup|initial-timeline|me|channels|message-authors|channels\/[^/]+\/timeline)(?:\?|$)/.exec(path)
  if (!match) return null
  const read = match[1].endsWith('/timeline') ? 'timeline' : match[1]
  return method === (read === 'message-authors' ? 'POST' : 'GET') ? read : null
}

function claimProxy(path: string, method: string, timeline: TimelineTag | null,
  entry: { receivedAt: number | null; status: number | null }, cutoff: number, transport: ProxyEvidence, claimed: Set<number>) {
  const candidates = transport.proxyRequests.flatMap((item, i) =>
    !claimed.has(i) && proxyMatch(item, path, method, timeline) && item.startAt <= cutoff ? [i] : [])
  // Chromium can retry a reset internally and report only the final response.
  const status = entry.receivedAt !== null && entry.receivedAt <= cutoff ? entry.status : null
  const response = status === null ? undefined : candidates.find((i) => transport.proxyRequests[i].status === status)
  const index = response ?? candidates[0] ?? null
  if (index !== null) claimed.add(index)
  return index
}

export function observeStartupRequests(page: Page, cdp: CDPSession) {
  let active = true
  let documentStatus: number | null = null
  const entries = new Map<Request, { start: number; end: number | null; status: number | null; receivedAt: number | null; failure: string | null }>()
  const websocketPaths = new Map<string, string>()
  const websocketErrors: Array<{ path: string; error: string }> = []
  const readAborts: StartupReadAbort[] = []
  cdp.on('Network.webSocketCreated', ({ requestId, url }) => websocketPaths.set(requestId, new URL(url).pathname))
  cdp.on('Network.webSocketFrameError', ({ requestId, errorMessage }) => {
    if (active) websocketErrors.push({ path: websocketPaths.get(requestId) ?? '(WebSocket)', error: errorMessage })
  })
  page.on('request', (request) => {
    if (active) entries.set(request, { start: now(), end: null, status: null, receivedAt: null, failure: null })
  })
  page.on('response', (response) => {
    if (!active) return
    const request = response.request()
    const entry = entries.get(request)
    if (entry) {
      entry.status = response.status()
      const timing = request.timing()
      entry.receivedAt = timing.responseStart >= 0 ? timing.startTime + timing.responseStart : now()
      if (timing.startTime > 0) entry.start = timing.startTime
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentStatus = entry.status
    }
  })
  page.on('requestfinished', (request) => {
    if (!active) return
    const entry = entries.get(request)
    if (!entry) return
    const timing = request.timing()
    entry.end = timing.responseEnd >= 0 ? Math.max(entry.start, timing.startTime + timing.responseEnd) : now()
  })
  page.on('requestfailed', (request) => {
    if (!active) return
    const entry = entries.get(request)
    if (!entry) return
    entry.end = now()
    entry.failure = request.failure()?.errorText ?? 'requestfailed'
  })

  return {
    beginTeardown() { active = false },
    observeReadAbort(abort: StartupReadAbort) {
      if (active && startupRead(abort.path, abort.method)) readAborts.push(abort)
    },
    observedReads(timeOrigin: number, fetches: StartupFetch[], transport: ProxyEvidence, cutoffMs: number) {
      const aborts = readAborts.concat(fetches.flatMap(({ path, signalAbortedAtMs }) =>
        signalAbortedAtMs === null ? [] : [{ path, method: 'GET', atMs: signalAbortedAtMs }]))
      const matched = new Set<StartupReadAbort>()
      const proxyMatches = new Set<number>()
      return [...entries].flatMap(([request, entry]) => {
        const path = requestPath(request)
        if (!listAndTimelineRead(path, request.method()) && !(request.method() === 'GET' && readinessRead(path))) return []
        const startMs = entry.start - timeOrigin
        if (startMs > cutoffMs) return []
        const timeline = readTimelineTag(request, path)
        const match = aborts.find((abort) => !matched.has(abort) && abort.path === path &&
          sameRead(abort.requestId, timeline?.requestId) && abort.atMs >= startMs - 5 &&
          (entry.end === null || abort.atMs <= entry.end - timeOrigin + 5))
        if (match) matched.add(match)
        const proxyRequestIndex = claimProxy(path, request.method(), timeline, entry, timeOrigin + cutoffMs, transport, proxyMatches)
        return [{
          path, startMs, readId: request.headers()['x-fukulow-read-id'] ?? null, timeline, proxyRequestIndex, status: entry.status,
          headersMs: entry.receivedAt === null ? null : entry.receivedAt - timeOrigin,
          endMs: entry.end === null || entry.failure ? null : entry.end - timeOrigin, abortedMs: match?.atMs ?? null,
          failedMs: entry.failure && entry.end !== null ? entry.end - timeOrigin : null, failure: entry.failure,
        }]
      })
    },
    finish(
      transport: ProxyEvidence, fetches: StartupFetch[], documentUrl: string,
      timeOrigin: number, cutoffMs: number, reachedTimeline: boolean, observationCutoffMs = cutoffMs,
    ) {
      const initial = new URL(documentUrl)
      const initialResponse = transport.proxyRequests.find(({ path, method, upgrade, outcome }) =>
        path === initial.pathname + initial.search && method === 'GET' && !upgrade && outcome === 'response')
      documentStatus ??= initialResponse?.status ?? null
      const cutoff = timeOrigin + cutoffMs
      const timelyFetches = fetches.filter((fetch) => fetch.startMs <= cutoffMs)
      const beforeEnd = [...entries].filter(([, entry]) => entry.start < cutoff)
      const proxyMatches = new Set<number>()
      const requests = beforeEnd.flatMap(([request, entry]) => {
        const path = requestPath(request)
        const method = request.method()
        const read = startupRead(path, method)
        if (!read) return []
        const timeline = readTimelineTag(request, path)
        const index = claimProxy(path, method, timeline, entry, cutoff, transport, proxyMatches)
        const timelyStatus = entry.receivedAt !== null && entry.receivedAt <= cutoff ? entry.status : null
        const timely = entry.end !== null && entry.end <= cutoff
        return [{
          read, url: request.url(), method, proxyRequestIndex: index, timeline,
          startMs: entry.start - timeOrigin, endMs: timely ? entry.end! - timeOrigin : null,
          status: timelyStatus, receivedMs: timelyStatus === null ? null : entry.receivedAt! - timeOrigin,
          failure: timely ? entry.failure : null,
          upstreamMs: index === null ? null : transport.proxyRequests[index].upstreamMs,
          outcome: timely ? entry.failure ? 'failed' : 'response' : 'pending',
        }]
      })

      const startupReads = requests.filter(({ read }) => read === 'startup')
      const fallback = requests.filter(({ read }) => read === 'channels' || read === 'timeline')
      const probeMatches = new Set<StartupFetch>()
      const fetchByRead = new Map<typeof startupReads[number], StartupFetch>()
      for (const read of startupReads) {
        const url = new URL(read.url)
        const probe = timelyFetches.find((fetch) => fetch.path === url.pathname + url.search && !probeMatches.has(fetch))
        if (probe) {
          fetchByRead.set(read, probe)
          probeMatches.add(probe)
        }
      }

      function startupRecord(index: number | null, browser: typeof startupReads[number] | undefined, unpaired?: StartupFetch) {
        const proxy = index === null ? undefined : transport.proxyRequests[index]
        const injection = transport.injections.find(({ requestIndex }) => requestIndex === index)
        const retry = proxy?.outcome === 'reset' && !browser && startupReads.find((read) => {
          if (read.proxyRequestIndex === null || index === null || read.proxyRequestIndex <= index) return false
          return transport.proxyRequests[read.proxyRequestIndex].path === proxy.path && read.startMs <= proxy.startAt - timeOrigin + 5
        }) || undefined
        const read = retry ?? browser
        const fetch = (read && fetchByRead.get(read)) ?? unpaired
        const startMs = fetch?.startMs ?? read?.startMs ?? (proxy!.startAt - timeOrigin)
        const fallbackAtMs = fallback.find((request) => request.startMs >= startMs)?.startMs ?? null
        const aborted = fetch?.signalAbortedAtMs
        return {
          proxyRequestIndex: index, upstreamMs: proxy?.upstreamMs ?? null,
          injectedDelayMs: injection?.fault.kind === 'delay' ? injection.fault.ms : 0,
          heldMs: injection?.heldMs ?? null,
          receivedMs: browser?.outcome === 'response' ? browser.endMs : null,
          abortedMs: aborted != null && aborted <= cutoffMs ? aborted :
            proxy?.outcome === 'reset' && proxy.endAt !== null ? proxy.endAt - timeOrigin : null,
          browserRetried: retry !== undefined, fallbackAtMs, fetch: fetch ?? null,
          path: classifyStartupPath({ read, proxy: retry ? undefined : proxy, fetch, fallback: fallbackAtMs !== null,
            cutoffMs, timeOrigin, reachedTimeline }),
        }
      }
      const startupRequests = transport.proxyRequests.flatMap((proxy, index) =>
        isStartupRequest(proxy.path, proxy.method) && proxy.startAt <= cutoff
          ? [startupRecord(index, startupReads.find(({ proxyRequestIndex }) => proxyRequestIndex === index))] : [])
      for (const read of startupReads) {
        if (read.proxyRequestIndex === null) startupRequests.push(startupRecord(null, read))
      }
      for (const probe of timelyFetches) {
        if (!probeMatches.has(probe)) startupRequests.push(startupRecord(null, undefined, probe))
      }

      const aborts = readAborts.concat(fetches.flatMap(({ path, signalAbortedAtMs }) =>
        signalAbortedAtMs === null ? [] : [{ path, method: 'GET', atMs: signalAbortedAtMs }]))
      // Each signal event can explain one cancellation in each observation stream.
      const browserAborts = new Set<StartupReadAbort>()
      const proxyAborts = new Set<StartupReadAbort>()
      function claimAbort(path: string, method: string, startAt: number, endAt: number | null,
        claimed: Set<StartupReadAbort>, endSlack: number, requestId?: string) {
        if (endAt === null) return false
        const match = aborts.find((abort) => abort.path === path && abort.method === method && !claimed.has(abort) &&
          sameRead(abort.requestId, requestId) && abort.atMs <= observationCutoffMs &&
          timeOrigin + abort.atMs >= startAt - 5 && timeOrigin + abort.atMs <= endAt + endSlack)
        if (!match) return false
        claimed.add(match)
        return true
      }
      const exemptedResets = new Set<number>()
      for (const [request, entry] of entries) {
        if (!entry.failure) continue
        if (!/^net::ERR_(?:ABORTED|CONNECTION_|EMPTY_RESPONSE|TIMED_OUT|ADDRESS_|NETWORK_|INTERNET_|INVALID_HTTP_RESPONSE|CONTENT_|INCOMPLETE_|FAILED|HTTP2_|SSL_|CERT_)/.test(entry.failure)) continue
        const path = requestPath(request)
        if (entry.failure === 'net::ERR_ABORTED' && request.isNavigationRequest() &&
            initialResponse?.status != null && (initialResponse.status === 204 || initialResponse.status === 205 ||
            initialResponse.status >= 400)) continue
        const method = request.method()
        if (entry.failure === 'net::ERR_ABORTED' && !request.isNavigationRequest() &&
            claimAbort(path, method, entry.start, entry.end, browserAborts, 0, readTimelineTag(request, path)?.requestId)) continue
        if (isStartupRequest(path, method)) {
          const reset = transport.proxyRequests.findIndex((item, index) => !exemptedResets.has(index) &&
            item.path === path && item.outcome === 'reset' && item.startAt >= entry.start - 5 &&
            item.endAt !== null && entry.end !== null && item.endAt <= entry.end)
          if (reset !== -1) {
            exemptedResets.add(reset)
            continue
          }
        }
        transport.transportErrors.push(`${path}: ${entry.failure}`)
      }
      for (const { path, error } of websocketErrors) {
        if (!transport.proxyRequests.some((item) => item.upgrade && item.path.split('?')[0] === path &&
            item.outcome === 'response' && item.status !== null && item.status !== 101 &&
            error.includes(`Unexpected response code: ${item.status}`))) {
          transport.transportErrors.push(`${path}: ${error}`)
        }
      }
      for (const proxy of transport.proxyRequests) {
        if (proxy.outcome !== 'client-abort') continue
        if (!proxy.upgrade && claimAbort(proxy.path, proxy.method, proxy.startAt, proxy.endAt, proxyAborts, 5, proxy.timeline?.requestId)) continue
        transport.transportErrors.push(`${proxy.path}: proxy saw a browser cancellation`)
      }
      return {
        documentStatus,
        requests, startupRequests, fallbackReads: fallback.length,
        startupPath: startupRequests[0]?.path ?? 'no-fallback:no-startup' as const,
        requestCountBeforeTimelineOrCap: beforeEnd.length,
        apiRequestCountBeforeTimelineOrCap: beforeEnd.filter(([request]) => requestPath(request).startsWith('/api/')).length,
      }
    },
  }
}
