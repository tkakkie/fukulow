import type { IncomingMessage } from 'node:http'
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2'
import type { Socket } from 'node:net'
import type { TLSSocket } from 'node:tls'
import { setTimeout as delay } from 'node:timers/promises'
import { diagnosticHeaders, diagnosticMethod, diagnosticPath } from './first-paint-startup-diag-redact.ts'
import { startupUpstream } from './first-paint-startup-upstream.ts'

export type Hop = ReturnType<typeof newHop>
type Stage = 'warmup' | 'prime' | 'capture' | 'close' | 'prepare' | 'replay' | 'preflight'
type Stamp = number | null
const stamp = (): Stamp => null

function newHop(path: string, method: string, stage: Stage, incomingId: number, streamId: number | null, protocol: string) {
  return {
    path, method, stage, incomingId, streamId, protocol, arrival: performance.now(),
    dispatch: stamp(), assigned: stamp(), tcp: stamp(), tls: stamp(), headersAt: stamp(),
    firstData: stamp(), end: stamp(), registeredMs: stamp(), downstreamHeaders: stamp(), finish: stamp(), close: stamp(),
    socketId: null as number | null, reused: null as boolean | null, upstreamProtocol: null as string | null,
    alpn: null as string | null, status: null as number | null, requestBytes: 0, upstreamBytes: 0, downstreamBytes: 0,
    writeWaits: [] as Array<{ start: number; end: number; outcome: 'resume' | 'close' }>,
    requestHeaders: {} as Record<string, string>, responseHeaders: {} as Record<string, string>,
    synthetic: false, aborted: false,
  }
}

export function diagnosticProxy(upstream: URL) {
  let next = 0
  const ids = new WeakMap<object, number>()
  const id = (object: object) => {
    const assigned = ids.get(object) ?? ++next
    ids.set(object, assigned)
    return assigned
  }
  let active: { stage: Stage; hops: Hop[]; pending: Set<Hop>; pool: ReturnType<typeof startupUpstream> | undefined } | undefined
  let document: { path: string; html: string } | undefined

  return {
    begin(stage: Stage) {
      if (active) throw new Error('Diagnostic proxy scope already active')
      const capture = { stage, hops: [] as Hop[], pending: new Set<Hop>(), pool: undefined as ReturnType<typeof startupUpstream> | undefined }
      active = capture
      return {
        stage(nextStage: Stage) { capture.stage = nextStage },
        document(path: string, html: string) { document = { path, html } },
        freshPool() { capture.pool = startupUpstream(upstream) },
        async settle(signal: AbortSignal) {
          while (capture.pending.size) await delay(5, undefined, { signal })
        },
        end() {
          capture.pool?.close()
          document = undefined
          active = undefined
          return { hops: structuredClone(capture.hops), unfinished: capture.pending.size }
        },
      }
    },
    takeDocument(req: Http2ServerRequest) {
      if (document && req.url === document.path && req.method === 'GET' &&
          req.headers['sec-fetch-dest'] === 'document' && req.headers['sec-fetch-mode'] === 'navigate') {
        const { html } = document
        document = undefined
        return html
      }
    },
    track(req: IncomingMessage | Http2ServerRequest, origin: string, res?: Http2ServerResponse) {
      const capture = active
      if (!capture) return
      const stream = 'stream' in req ? req.stream : undefined
      const hop = newHop(diagnosticPath(req.url ?? '/'), diagnosticMethod(req.method ?? ''), capture.stage,
        id(stream?.session ?? req.socket), stream?.id ?? null, stream ? 'h2' : 'http/1.1')
      hop.requestHeaders = diagnosticHeaders(req.headers, origin)
      capture.hops.push(hop)
      capture.pending.add(hop)
      if (res) req.on('data', (chunk: Buffer) => { hop.requestBytes += chunk.length })
      let paused: number | undefined
      function resume(outcome: 'resume' | 'close') {
        if (paused === undefined) return
        hop.writeWaits.push({ start: paused, end: performance.now(), outcome })
        paused = undefined
      }
      function closed() {
        hop.close = performance.now()
        hop.aborted = res ? res.stream.aborted || hop.finish === null : hop.status === null
        resume('close')
        capture?.pending.delete(hop)
      }
      if (res) {
        res.once('finish', () => {
          if (!res.stream.aborted && res.headersSent && res.stream.rstCode === 0) hop.finish = performance.now()
        })
        res.once('close', closed)
      } else req.socket.once('close', closed)
      return {
        synthetic(bytes: number) {
          hop.synthetic = true
          hop.status = 200
          hop.downstreamHeaders = performance.now()
          hop.downstreamBytes = bytes
        },
        dispatched(pool: ReturnType<typeof startupUpstream>) {
          hop.dispatch = performance.now()
          const target = (capture.pool ?? pool).request(req)
          target.once('socket', (socket: Socket) => {
            hop.assigned = performance.now()
            hop.socketId = id(socket)
            hop.reused = target.reusedSocket
            const protocol = () => {
              hop.alpn = (socket as TLSSocket).alpnProtocol || null
              hop.upstreamProtocol = hop.alpn ?? 'http/1.1'
            }
            if (socket.connecting) socket.once('connect', () => { hop.tcp = performance.now() })
            if (socket.connecting && upstream.protocol === 'https:') {
              socket.once('secureConnect', () => { hop.tls = performance.now(); protocol() })
            } else protocol()
          })
          target.once('response', (reply) => { hop.headersAt = performance.now(); hop.status = reply.statusCode ?? null })
          target.once('upgrade', (reply) => { hop.headersAt = performance.now(); hop.status = reply.statusCode ?? null })
          return target
        },
        registered(ms: number | null) { hop.registeredMs = ms },
        upgraded(reply: IncomingMessage) {
          hop.responseHeaders = diagnosticHeaders(reply.headers, origin)
          hop.downstreamHeaders = performance.now()
        },
        reply(reply: IncomingMessage) {
          hop.responseHeaders = diagnosticHeaders(reply.headers, origin)
          if (res) hop.downstreamHeaders = performance.now()
          reply.on('data', (chunk: Buffer) => {
            hop.firstData ??= performance.now()
            hop.upstreamBytes += chunk.length
            if (res && !res.destroyed) hop.downstreamBytes += chunk.length
          })
          reply.once('end', () => { hop.end = performance.now() })
          if (res) {
            reply.on('pause', () => {
              if (res.writableNeedDrain) paused ??= performance.now()
            })
            reply.on('resume', () => resume('resume'))
          }
        },
      }
    },
  }
}
