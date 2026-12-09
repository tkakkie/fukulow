import { setTimeout as delay } from 'node:timers/promises'
import type { Attempt, Timing } from '../../load/startup-1367-diag/browser-artifact.ts'
import { channel, org } from '../../load/startup-1367-diag/plan.ts'
import { validReadShape, type Read } from '../../load/startup-1367-diag/browser-reads.ts'
import { joinOccurrences } from './first-paint-startup-diag-join.ts'
import type { observeDiagnosticNetwork } from './first-paint-startup-diag-network.ts'
import type { pageScriptResults, pageTimings } from './first-paint-startup-diag-page.ts'
import type { Hop } from './first-paint-startup-diag-proxy.ts'

type Network = ReturnType<typeof observeDiagnosticNetwork>
type PageTimes = Awaited<ReturnType<typeof pageTimings>>

export function initialNetworkReads(network: Pick<Network, 'reads'>, reads: Read[]) {
  return reads.map(read => ({ read, event: network.reads.find(event => event.path === read.path && event.method === 'GET') }))
}

export async function waitForInitialReads(network: Pick<Network, 'reads'>, reads: Read[], signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted()
    const initial = initialNetworkReads(network, reads)
    if (initial.every(({ event }) => event && event.end !== null)) return initial
    await delay(5, undefined, { signal })
  }
}

export async function validateBrowserBodies(network: Network, reads: Read[], signal: AbortSignal) {
  const initial = await waitForInitialReads(network, reads, signal)
  return new Map(await Promise.all(initial.map(async ({ read, event }) => {
    const shape = event && event.status === 200 ? await network.body(event, signal)
      .then(body => validReadShape(body, read.name, org, channel), () => null) : null
    return [read.name, shape] as const
  })))
}

export function browserAttempt(input: {
  network?: Network; page?: PageTimes; hops: Hop[]; expected: Read[];
  document: { path: string; resolvedPath?: string };
  shapes?: Awaited<ReturnType<typeof validateBrowserBodies>>; script?: Awaited<ReturnType<typeof pageScriptResults>>;
  failures: string[];
}): Attempt {
  const { network, page, hops, expected, document, shapes, script, failures } = input
  if (page?.navigationPath !== document.path) failures.push('document-route-unconfirmed')
  if (document.resolvedPath !== undefined && page?.resolvedPath !== document.resolvedPath) {
    failures.push('resolved-route-unconfirmed')
  }
  const capture = hops.filter(hop => hop.stage === 'capture')
  const proxy = capture.map(hop => ({ method: hop.method, path: hop.path, start: hop.arrival, end: hop.end ?? hop.close, hop }))
  const joins = joinOccurrences(network?.reads.filter(event => !event.fromCache) ?? [], proxy)
  const resources = joinOccurrences(network?.reads ?? [],
    page?.resources.map(entry => ({ ...entry, method: 'GET' })) ?? [])
  const reads = initialNetworkReads(network ?? { reads: [] }, expected).flatMap(({ read, event }): Timing[] => {
    if (!event) {
      failures.push(`missing-${read.name}`)
      return []
    }
    const join = joins.find(item => item.left.includes(event))
    const hop = join?.coverage === 'measured' ? join.right[0].hop : undefined
    const parsed = script?.find(result => result.name === read.name)
    const resource = resources.find(item => item.left.includes(event))
    const browserResource = resource?.coverage === 'measured' ? resource.right[0] : undefined
    const resourceEnd = browserResource?.end ?? null
    const browserQueue = browserResource && browserResource.requestStart >= browserResource.fetchStart &&
      browserResource.requestStart > 0 ? browserResource.requestStart - browserResource.fetchStart : null
    const shape = parsed?.shape ?? shapes?.get(read.name) ?? null
    if (event.status !== 200 || event.protocol !== 'h2' || event.end === null || event.failed || shape !== true) {
      failures.push(`incomplete-${read.name}`)
    }
    if (!hop || hop.status !== 200 || hop.end === null) failures.push(`proxy-${join?.coverage ?? 'unavailable'}-${read.name}`)
    return [{
      name: read.name, start: event.start, headers: event.headers, end: event.failed ? null : event.end,
      parse: parsed?.parse ?? null, browserQueue, bytes: hop?.upstreamBytes ?? null, encoding: event.responseHeaders['content-encoding'] ?? null,
      status: event.status, protocol: event.protocol, shape, hop,
      ...(parsed ? { scriptStart: parsed.start, scriptHeaders: parsed.headers, resourceEnd,
        parseAfterBodyMs: parsed.parse !== null && resourceEnd !== null ? parsed.parse - resourceEnd : null } : {}),
    }]
  })
  const extraInitial = network?.reads.filter(event => event.method === 'GET' && event.path.includes('/api/v1/orgs/') &&
    /\/(startup|initial-timeline)(\?|$)/.test(event.path) && !event.path.includes('history_generation=') &&
    !expected.some(read => read.path === event.path))
  if (extraInitial?.length) failures.push('unexpected-startup-route-or-endpoint')
  const networkReads = network?.reads ?? []
  const first = networkReads[0]
  const clock = first ? {
    cdpEpochOffset: first.wallStart - first.start, nodeTimeOrigin: performance.timeOrigin,
    // CDP wallTime is a separate clock; the page round trip bounds the Node/renderer alignment.
    cdpEpochOffsetSpread: Math.max(...networkReads.map(read => Math.abs(read.wallStart - read.start - (first.wallStart - first.start)))),
    page: page?.calibration ?? null,
  } : null
  return { reads, failures, hops, detail: {
    network: network?.reads, sockets: network?.sockets, page, clock,
    joins: joins.map(({ left, right, coverage }) => ({
      path: (left[0] ?? right[0]).path, cdp: left.map(item => item.start), proxy: right.map(item => item.start), coverage,
    })),
    resourceJoins: resources.map(({ left, right, coverage }) => ({
      path: (left[0] ?? right[0]).path, cdp: left.map(item => item.start), resource: right.map(item => item.start), coverage,
    })),
  } }
}
