import type { CDPSession } from '@playwright/test'
import { diagnosticHeaders, diagnosticMethod, diagnosticPath } from './first-paint-startup-diag-redact.ts'

type Headers = Record<string, string>
function networkRead(method: string, path: string, start: number, wallStart: number, requestHeaders: Headers) {
  return {
    method, path, start, wallStart, requestHeaders, extraRequest: false, responseHeaders: {} as Headers, extraResponse: false,
    status: null as number | null, headers: null as number | null, end: null as number | null,
    bytes: null as number | null, protocol: null as string | null, connection: null as number | null,
    reused: null as boolean | null, timing: null as Record<string, number> | null,
    fromCache: false, failed: false,
  }
}
export type NetworkRead = ReturnType<typeof networkRead>

export function observeDiagnosticNetwork(cdp: CDPSession, origin: string) {
  const reads: NetworkRead[] = []
  const requests = new Map<string, NetworkRead[]>()
  const requestExtras = new Map<string, Headers[]>()
  const responseExtras = new Map<string, Headers[]>()
  const expectsExtras = new WeakSet<NetworkRead>()
  const ids = new WeakMap<NetworkRead, string>()
  const connections = new Map<number, number>()
  const sockets: Array<{ path: string; event: string; at: number; opcode?: number; status?: number }> = []
  const websocketPaths = new Map<string, string>()
  const latest = (id: string) => requests.get(id)?.at(-1)
  const headers = (input: Record<string, unknown>) => diagnosticHeaders(input, origin)

  function attachExtra(id: string) {
    const entries = requests.get(id) ?? []
    const rq = requestExtras.get(id)
    const rs = responseExtras.get(id)
    for (const entry of entries) {
      if (!expectsExtras.has(entry)) continue
      if (!entry.extraRequest && rq?.length) {
        entry.requestHeaders = { ...entry.requestHeaders, ...rq.shift() }
        entry.extraRequest = true
      }
      if (!entry.extraResponse && rs?.length) {
        entry.responseHeaders = { ...entry.responseHeaders, ...rs.shift() }
        entry.extraResponse = true
      }
    }
  }
  cdp.on('Network.requestWillBeSent', ({ requestId, request, timestamp, wallTime, redirectResponse, redirectHasExtraInfo }) => {
    const entries = requests.get(requestId) ?? []
    const previous = entries.at(-1)
    if (previous && redirectResponse) {
      previous.end = timestamp * 1000
      previous.status = redirectResponse.status
      if (redirectHasExtraInfo) expectsExtras.add(previous)
    }
    const entry = networkRead(diagnosticMethod(request.method), diagnosticPath(request.url), timestamp * 1000, wallTime * 1000, headers(request.headers))
    reads.push(entry)
    entries.push(entry)
    requests.set(requestId, entries)
    ids.set(entry, requestId)
    attachExtra(requestId)
  })
  cdp.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers: fields }) => {
    const queue = requestExtras.get(requestId) ?? []
    queue.push(headers(fields))
    requestExtras.set(requestId, queue)
    attachExtra(requestId)
  })
  cdp.on('Network.responseReceivedExtraInfo', ({ requestId, headers: fields }) => {
    const queue = responseExtras.get(requestId) ?? []
    queue.push(headers(fields))
    responseExtras.set(requestId, queue)
    attachExtra(requestId)
  })
  cdp.on('Network.responseReceived', ({ requestId, timestamp, response, hasExtraInfo }) => {
    const entry = latest(requestId)
    if (!entry) return
    entry.status = response.status
    entry.headers = timestamp * 1000
    entry.responseHeaders = headers(response.headers)
    entry.protocol = response.protocol && ['h2', 'http/1.1', 'h3'].includes(response.protocol) ? response.protocol : null
    if (response.connectionId > 0) {
      if (!connections.has(response.connectionId)) connections.set(response.connectionId, connections.size + 1)
      entry.connection = connections.get(response.connectionId) ?? null
    }
    entry.reused = response.connectionReused
    entry.fromCache ||= !!(response.fromDiskCache || response.fromServiceWorker || response.fromPrefetchCache)
    entry.timing = response.timing ? Object.fromEntries(Object.entries(response.timing)
      .filter(([, value]) => typeof value === 'number' && value >= 0)) : null
    if (hasExtraInfo) expectsExtras.add(entry)
    attachExtra(requestId)
  })
  cdp.on('Network.requestServedFromCache', ({ requestId }) => {
    const entry = latest(requestId)
    if (entry) entry.fromCache = true
  })
  cdp.on('Network.loadingFinished', ({ requestId, timestamp, encodedDataLength }) => {
    const entry = latest(requestId)
    if (!entry) return
    entry.end = timestamp * 1000
    entry.bytes = encodedDataLength
  })
  cdp.on('Network.loadingFailed', ({ requestId, timestamp }) => {
    const entry = latest(requestId)
    if (!entry) return
    entry.end = timestamp * 1000
    entry.failed = true
  })
  cdp.on('Network.webSocketCreated', ({ requestId, url }) => { websocketPaths.set(requestId, diagnosticPath(url)) })
  const socket = (id: string, event: string, timestamp: number, extra = {}) => {
    sockets.push({ path: websocketPaths.get(id) ?? '/other', event, at: timestamp * 1000, ...extra })
  }
  cdp.on('Network.webSocketWillSendHandshakeRequest', ({ requestId, timestamp }) => socket(requestId, 'handshake', timestamp))
  cdp.on('Network.webSocketHandshakeResponseReceived', ({ requestId, timestamp, response }) =>
    socket(requestId, 'handshake-response', timestamp, { status: response.status }))
  cdp.on('Network.webSocketFrameSent', ({ requestId, timestamp, response }) =>
    socket(requestId, 'sent', timestamp, { opcode: response.opcode }))
  cdp.on('Network.webSocketFrameReceived', ({ requestId, timestamp, response }) =>
    socket(requestId, 'received', timestamp, { opcode: response.opcode }))
  cdp.on('Network.webSocketClosed', ({ requestId, timestamp }) => socket(requestId, 'closed', timestamp))

  return {
    reads, sockets,
    async body(entry: NetworkRead, signal: AbortSignal): Promise<unknown> {
      const requestId = ids.get(entry)
      if (!requestId || entry.failed || latest(requestId) !== entry || entry.end === null) return undefined
      const response = await cdp.send('Network.getResponseBody', { requestId }, { signal, timeout: 800 })
      return JSON.parse(response.base64Encoded ? Buffer.from(response.body, 'base64').toString('utf8') : response.body)
    },
  }
}
