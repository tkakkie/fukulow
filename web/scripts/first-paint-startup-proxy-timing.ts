import type { ClientRequest, IncomingMessage } from 'node:http'
import type { Http2ServerRequest } from 'node:http2'
import type { Socket } from 'node:net'

const stamp = (): number | null => null

export type StartupProxyTiming = {
  upstreamHeadersAt: number | null
  upstreamFirstDataAt: number | null
  upstreamLastDataAt: number | null
  downstreamFirstDataAt: number | null
  downstreamLastDataAt: number | null
  downstreamBlockedAt: number | null
  downstreamDrainWaitMs: number | null
  socketAssignedAt: number | null
  tcpConnectedAt: number | null
  tlsConnectedAt: number | null
  requestFlushedAt: number | null
  downstreamConnection: number
  downstreamReused: boolean
  upstreamSocket: number | null
  upstreamReused: boolean | null
  upstreamStatus: number | null
  encoding: string | null
  appLogKey?: number
  appHandler?: { coverage: 'measured'; durationMs: number } | { coverage: 'unavailable' | 'ambiguous' }
}

const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const encodingName = /^(gzip|br|zstd|deflate|identity)(, *(gzip|br|zstd|deflate|identity))*$/

export function safeStartupEncoding(value: unknown): string | null {
  return typeof value === 'string' && encodingName.test(value) ? value : null
}

export function startupProxyTiming(now: () => number, tls: boolean) {
  let nextConnection = 0
  let nextAppLogKey = 0
  const upstream = new WeakMap<Socket, number>()
  const downstream = new WeakMap<object, number>()
  const received = new WeakMap<StartupProxyTiming, IncomingMessage>()
  const appLogIds = new Map<number, string>()

  function incoming(req: Http2ServerRequest | IncomingMessage, capture: boolean): StartupProxyTiming | undefined {
    const connection = ('stream' in req ? req.stream.session : undefined) ?? req.socket
    const previous = downstream.get(connection)
    const id = previous ?? ++nextConnection
    if (previous === undefined) downstream.set(connection, id)
    if (!capture) return
    return {
      upstreamHeadersAt: stamp(), upstreamFirstDataAt: stamp(), upstreamLastDataAt: stamp(),
      downstreamFirstDataAt: stamp(), downstreamLastDataAt: stamp(),
      downstreamBlockedAt: stamp(), downstreamDrainWaitMs: stamp(),
      socketAssignedAt: stamp(), tcpConnectedAt: stamp(), tlsConnectedAt: stamp(), requestFlushedAt: stamp(),
      downstreamConnection: id, downstreamReused: previous !== undefined,
      upstreamSocket: null, upstreamReused: null, upstreamStatus: null, encoding: null,
    }
  }

  function dispatched(timing: StartupProxyTiming, request: ClientRequest) {
    request.once('socket', (socket: Socket) => {
      timing.socketAssignedAt = now()
      timing.upstreamReused = request.reusedSocket
      const id = upstream.get(socket) ?? ++nextConnection
      upstream.set(socket, id)
      timing.upstreamSocket = id
      if (socket.connecting) {
        socket.once('connect', () => { timing.tcpConnectedAt = now() })
        if (tls) socket.once('secureConnect', () => { timing.tlsConnectedAt = now() })
      }
    })
    request.once('finish', () => { timing.requestFlushedAt = now() })
  }

  function headers(timing: StartupProxyTiming, response: IncomingMessage) {
    timing.upstreamHeadersAt = now()
    timing.upstreamStatus = response.statusCode ?? null
    received.set(timing, response)
  }

  // Only this post-navigation step checks strings. Raw header values stay in memory.
  function finalize(timing: StartupProxyTiming) {
    const response = received.get(timing)
    if (!response) return
    received.delete(timing)
    const encoding = response.headers['content-encoding']
    timing.encoding = encoding === undefined ? 'identity' : safeStartupEncoding(encoding)
    const id = response.headers['x-request-id']
    if (typeof id === 'string' && uuidV4.test(id)) {
      timing.appLogKey = ++nextAppLogKey
      appLogIds.set(timing.appLogKey, id)
    }
  }

  return { incoming, dispatched, headers, finalize, appLogIds }
}
