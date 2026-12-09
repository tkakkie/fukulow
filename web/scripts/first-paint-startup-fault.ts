import { once } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { constants, createSecureServer, type Http2ServerRequest, type Http2ServerResponse, type OutgoingHttpHeaders } from 'node:http2'
import type { TLSSocket } from 'node:tls'
import type { diagnosticProxy } from './first-paint-startup-diag-proxy.ts'
import { startupProxyTls } from './first-paint-startup-tls.ts'
import { responseHeaders, startupUpstream, writeUpgradeHead } from './first-paint-startup-upstream.ts'
import type { Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { timelineTag, type TimelineTag } from './first-paint-startup-timeline-evidence.ts'
import type { components } from '../src/api-schema.d.ts'
import { fault1487, type Condition1487 } from './first-paint-1487-fault.ts'
import { startupProxyTiming, type StartupProxyTiming } from './first-paint-startup-proxy-timing.ts'

export type StartupFaultMode = 'first-only' | 'all-matching-T'

export type StartupFault =
  | { kind: 'none' | 'reset' | 'invalid' | 'hang' }
  | { kind: 'delay'; ms: number }
  | { kind: 'status'; status: 500 | 503 }

export function parseStartupFault(raw: string | undefined): StartupFault | undefined {
  if (raw === undefined) return undefined
  if (raw === 'none' || raw === 'reset' || raw === 'invalid' || raw === 'hang') return { kind: raw }
  if (raw === 'status:500' || raw === 'status:503') return { kind: 'status', status: raw === 'status:500' ? 500 : 503 }
  const match = /^delay:(\d+)$/.exec(raw)
  if (match && Number(match[1]) <= 2_147_483_647) return { kind: 'delay', ms: Number(match[1]) }
  throw new Error('FIRST_PAINT_STARTUP_FAULT must be none, delay:<ms>, status:500, status:503, reset, invalid, or hang')
}

export const startupNow = () => performance.timeOrigin + performance.now()
export const isStartupRequest = (path: string, method: string) =>
  method === 'GET' && /^\/api\/v1\/orgs\/[^/]+\/startup(?:\?|$)/.test(path)

export const isListRequest = (path: string, method: string) =>
  isStartupRequest(path, method) && new URL(path, 'https://localhost').searchParams.get('timeline') === 'false'
export const isInitialTimelineRequest = (path: string, method: string) =>
  method === 'GET' && /^\/api\/v1\/orgs\/[^/]+\/initial-timeline(?:\?|$)/.test(path)
export const isChannelsRead = (path: string) =>
  /^\/api\/v1\/orgs\/[^/]+\/channels(?:\?|$)/.test(path) && new URL(path, 'https://localhost').searchParams.get('archived') !== 'true'
const faultTargets = { startup: isStartupRequest, list: isListRequest, timeline: isInitialTimelineRequest }
export type StartupFaultTarget = keyof typeof faultTargets
export const matchesFaultTarget = (target: StartupFaultTarget, path: string, method: string) => faultTargets[target](path, method)

export type ProxyTransfer = {
  upstreamDispatchAt: number | null
  upstreamCompleteAt: number | null
  upstreamBodyBytes: number
  downstreamBodyBytes: number
}
export type ProxyRequest = {
  timing?: StartupProxyTiming
  timeline?: TimelineTag | null
  transfer?: ProxyTransfer
  path: string
  method: string
  upgrade: boolean
  startAt: number
  headersAt: number | null
  bodyEndAt: number | null
  upstreamMs: number | null
  endAt: number | null
  proxyMs: number | null
  status: number | null
  outcome: 'pending' | 'response' | 'client-abort' | 'reset' | 'released' | 'error'
  error: string | null
}

export type StartupInjection = {
  requestIndex: number
  fault: StartupFault
  outcome: 'pending' | 'applied' | 'released' | 'failed'
  delayEndAt: number | null
  heldMs: number | null
  bodyOnly?: true
}

export type ProxyEvidence = {
  proxyRequests: ProxyRequest[]
  injections: StartupInjection[]
  transportErrors: string[]
  heldRequests: number
}

export async function startStartupProxy(upstream: URL, fault: StartupFault, faultTarget: StartupFaultTarget = 'startup',
  diagnostic?: ReturnType<typeof diagnosticProxy>, faultMode: StartupFaultMode = 'first-only', requestTracing = false) {
  if (faultMode === 'all-matching-T' && (faultTarget !== 'timeline' || !['delay', 'hang'].includes(fault.kind))) {
    throw new Error('all-matching-T requires a Timeline delay or hang')
  }
  let active: ReturnType<typeof beginNavigation> | undefined
  const { key, cert, spkiHash } = startupProxyTls()
  const upstreamPool = startupUpstream(upstream)
  const timingCapture = requestTracing ? startupProxyTiming(startupNow, upstream.protocol === 'https:') : undefined
  const sockets = new Set<Socket>()
  const owner = new WeakMap<Socket, NonNullable<typeof active>>()
  const server = createSecureServer({ key, cert, allowHTTP1: true }, (req, res) => {
    if (req.httpVersionMajor === 2) {
      void forward(req, res)
    } else {
      // HTTP/1.1 is enabled for Chromium's WebSocket upgrade.
      reportTransport(active, 'Expected HTTP/2 for a browser request')
      res.writeHead(505).end()
    }
  })
  server.on('secureConnection', (socket: TLSSocket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('session', (session) => {
    const socket = session.socket
    session.on('error', (error) => reportTransport(owner.get(socket), error.message))
  })
  server.on('tlsClientError', (error) => reportTransport(active, error.message))
  server.on('clientError', (error, socket) => {
    reportTransport(owner.get(socket) ?? active, error.message)
    socket.destroy()
  })

  function reportTransport(record: typeof active, error: string) {
    if (record && !record.tearingDown) record.transportErrors.push(error)
  }

  server.on('upgrade', (req, socket: Socket, head: Buffer) => {
    const { record, entry, finish } = track(req, true)
    const trace = diagnostic?.track(req, origin)
    const timing = entry.timing
    const transfer: ProxyTransfer | undefined = timing ? {
      upstreamDispatchAt: startupNow(), upstreamCompleteAt: null, upstreamBodyBytes: 0, downstreamBodyBytes: 0,
    } : undefined
    if (transfer) entry.transfer = transfer
    const target = trace ? trace.dispatched(upstreamPool) : upstreamPool.request(req)
    if (timing) timingCapture?.dispatched(timing, target)
    let peer: Socket | undefined
    socket.on('error', (error) => reportTransport(record, error.message))
    function release() {
      target.destroy()
      peer?.destroy()
      socket.destroy()
      record?.stops.delete(release)
    }
    record?.stops.add(release)
    socket.once('close', () => {
      if (entry.outcome === 'pending') finish('client-abort')
      release()
    })
    target.on('error', (error) => {
      failUpstream(record, entry, finish, error)
      socket.destroy()
    })
    target.on('response', (response) => {
      if (record?.tearingDown) {
        response.destroy()
        return
      }
      if (timing) timingCapture?.headers(timing, response)
      entry.upstreamMs = startupNow() - entry.startAt
      entry.headersAt = startupNow()
      entry.status = response.statusCode ?? null
      writeUpgradeHead(socket, response, false)
      response.once('end', () => {
        entry.bodyEndAt = startupNow()
        if (transfer) transfer.upstreamCompleteAt = entry.bodyEndAt
        finish('response')
      })
      response.on('error', (error) => {
        failUpstream(record, entry, finish, error)
        socket.destroy()
      })
      trace?.reply(response)
      if (timing && transfer) response.on('data', (chunk: Buffer) => {
        if (record?.tearingDown) return
        const at = startupNow()
        timing.upstreamFirstDataAt ??= at
        timing.upstreamLastDataAt = at
        transfer.upstreamBodyBytes += chunk.length
        if (!socket.destroyed) {
          timing.downstreamFirstDataAt ??= at
          timing.downstreamLastDataAt = at
          transfer.downstreamBodyBytes += chunk.length
        }
      })
      response.pipe(socket)
    })
    target.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      peer = upstreamSocket
      if (record?.tearingDown) {
        peer.destroy()
        return
      }
      if (timing) timingCapture?.headers(timing, response)
      entry.upstreamMs = startupNow() - entry.startAt
      entry.headersAt = startupNow()
      finish('response', undefined, response.statusCode)
      peer.on('error', (error) => {
        failUpstream(record, entry, finish, error)
        socket.destroy()
      })
      peer.once('close', () => socket.destroy())
      trace?.upgraded(response)
      writeUpgradeHead(socket, response, true)
      if (upstreamHead.length) socket.write(upstreamHead)
      if (head.length) peer.write(head)
      peer.pipe(socket).pipe(peer)
    })
    target.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing startup proxy address')
  const origin = `https://${upstream.hostname}:${address.port}`

  function beginNavigation(condition1487?: Condition1487) {
    if (active) throw new Error('Startup proxy already has an active navigation')
    if (condition1487 !== undefined && (fault.kind !== 'none' || diagnostic)) throw new Error('#1487 requires a plain startup proxy')
    const navigation = {
      condition1487,
      proxyRequests: [] as ProxyRequest[],
      injections: [] as StartupInjection[],
      transportErrors: [] as string[],
      stops: new Set<() => void>(),
      tearingDown: false,
      beginTeardown() {
        navigation.tearingDown = true
      },
      end(): ProxyEvidence {
        if (active !== navigation) throw new Error('Startup proxy navigation is not active')
        navigation.beginTeardown()
        // Release open streams, including an intentional hang the product never aborted.
        for (const stop of navigation.stops) {
          try {
            stop()
          } catch {
            // A failed release stays registered for the leak check.
          }
        }
        const heldRequests = navigation.stops.size
        active = undefined
        if (timingCapture) {
          for (const { timing } of navigation.proxyRequests) if (timing) timingCapture.finalize(timing)
        }
        return {
          proxyRequests: structuredClone(navigation.proxyRequests),
          injections: structuredClone(navigation.injections),
          transportErrors: [...navigation.transportErrors],
          heldRequests,
        }
      },
    }
    active = navigation
    return navigation
  }

  function track(req: IncomingMessage | Http2ServerRequest, upgrade = false) {
    const record = active?.tearingDown ? undefined : active
    if (record) owner.set(req.socket, record)
    const path = req.url ?? '/'
    const entry: ProxyRequest = {
      path, timeline: timelineTag(path, (name) => req.headers[name]), method: req.method ?? 'GET', upgrade, startAt: startupNow(),
      upstreamMs: null, headersAt: null, bodyEndAt: null, endAt: null, proxyMs: null, status: null, outcome: 'pending', error: null,
    }
    const timing = timingCapture?.incoming(req, !!record)
    if (timing) entry.timing = timing
    const index = record ? record.proxyRequests.push(entry) - 1 : -1
    function finish(outcome: ProxyRequest['outcome'], error?: unknown, status?: number) {
      if (entry.outcome !== 'pending' || (record?.tearingDown && outcome !== 'released')) return
      entry.outcome = outcome
      entry.endAt = startupNow()
      entry.proxyMs = entry.endAt - entry.startAt
      entry.status = status ?? entry.status
      entry.error = error === undefined ? null : String(error)
    }
    return { record, entry, index, finish }
  }

  function failUpstream(record: typeof active, entry: ProxyRequest, finish: ReturnType<typeof track>['finish'], error: unknown) {
    if (record?.tearingDown || entry.outcome === 'client-abort') return
    if (entry.outcome === 'response') {
      entry.outcome = 'error'
      entry.error = String(error)
    } else {
      finish('error', error)
    }
  }

  async function forward(req: Http2ServerRequest, res: Http2ServerResponse) {
    const trace = diagnostic?.track(req, origin, res)
    const { record, entry, index, finish } = track(req)
    const timing = entry.timing
    const transfer: ProxyTransfer = { upstreamDispatchAt: null, upstreamCompleteAt: null,
      upstreamBodyBytes: 0, downstreamBodyBytes: 0 }
    entry.transfer = transfer
    const html = diagnostic?.takeDocument(req)
    if (html !== undefined) {
      trace?.synthetic(Buffer.byteLength(html))
      transfer.downstreamBodyBytes = Buffer.byteLength(html)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const scopedFault = record?.condition1487 === undefined || entry.method !== 'GET' ? undefined :
      fault1487(record.condition1487, record, isListRequest(entry.path, 'GET') ? 'list' :
        isInitialTimelineRequest(entry.path, 'GET') ? 'timeline' : isChannelsRead(entry.path) ? 'replacement' : null)
    const selectedFault = scopedFault?.fault ?? fault
    const injection: StartupInjection | undefined = scopedFault ? {
      ...scopedFault, requestIndex: index, outcome: 'pending', delayEndAt: null, heldMs: null,
    } : record && fault.kind !== 'none' &&
      (faultMode === 'all-matching-T' || !record.injections.length) && matchesFaultTarget(faultTarget, entry.path, entry.method)
      ? { requestIndex: index, fault, outcome: 'pending', delayEndAt: null, heldMs: null }
      : undefined
    if (injection) record?.injections.push(injection)
    let target: ReturnType<typeof upstreamPool.request> | undefined
    let holdStart: number | undefined

    function stop(outcome: 'client-abort' | 'released') {
      if (injection?.outcome === 'pending') {
        // A canceled delayed request was still under treatment, even when its upstream had not replied.
        injection.outcome = selectedFault.kind === 'hang' ? 'released' : selectedFault.kind === 'delay' ? 'applied' : 'failed'
        if (holdStart !== undefined) injection.heldMs = startupNow() - holdStart
      }
      finish(outcome)
      controller.abort()
      target?.destroy()
      if (!res.stream.destroyed) res.stream.close(constants.NGHTTP2_CANCEL)
      record?.stops.delete(release)
    }
    function release() {
      stop('released')
    }
    record?.stops.add(release)
    res.once('close', () => {
      if (res.writableFinished || signal.aborted) return
      if (record?.tearingDown) return
      stop('client-abort')
    })
    res.once('finish', () => {
      // The HTTP/2 compatibility response also emits 'finish' on stream cancellation.
      if (!res.headersSent || res.stream.aborted) {
        if (!record?.tearingDown && !signal.aborted) stop('client-abort')
        return
      }
      if (!record?.tearingDown && entry.outcome === 'pending' && entry.headersAt !== null) entry.bodyEndAt = startupNow()
      finish('response', undefined, res.statusCode)
      record?.stops.delete(release)
    })
    res.stream.on('error', (error) => {
      if (!signal.aborted && entry.outcome !== 'reset') reportTransport(record, error.message)
    })
    const writeHeaders = (status: number, headers: OutgoingHttpHeaders) => {
      res.writeHead(status, headers)
      if (!record?.tearingDown) {
        entry.headersAt = startupNow()
        entry.status = status
      }
    }
    const writeJson = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      writeHeaders(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers })
      const encoded = JSON.stringify(body)
      transfer.downstreamBodyBytes += Buffer.byteLength(encoded)
      if (timing) timing.downstreamFirstDataAt = timing.downstreamLastDataAt = startupNow()
      res.end(encoded)
    }
    try {
      if (injection) {
        req.resume()
        switch (selectedFault.kind) {
          case 'reset': {
            injection.outcome = 'applied'
            finish('reset')
            res.stream.close(constants.NGHTTP2_INTERNAL_ERROR)
            record?.stops.delete(release)
            return
          }
          case 'hang':
            holdStart = startupNow()
            return
          case 'status': {
            const body: components['schemas']['ErrorBody'] = {
              error: selectedFault.status === 500 ? 'internal_error' : 'service_unavailable',
            }
            writeJson(selectedFault.status, body, selectedFault.status === 503 ? { 'Retry-After': '1' } : {})
            injection.outcome = 'applied'
            return
          }
          case 'invalid':
            writeJson(200, { channel_list: {} })
            injection.outcome = 'applied'
            return
        }
      }
      const requestAt = transfer.upstreamDispatchAt = startupNow()
      target = trace ? trace.dispatched(upstreamPool) : upstreamPool.request(req)
      if (timing) timingCapture?.dispatched(timing, target)
      const response = new Promise<IncomingMessage>((resolve, reject) => {
        target!.once('response', timing ? (reply) => {
          if (!signal.aborted && !record?.tearingDown) timingCapture?.headers(timing, reply)
          resolve(reply)
        } : resolve)
        target!.on('error', reject)
      })
      if (injection) target.end()
      else req.pipe(target)
      const reply = await response
      if (!signal.aborted && !record?.tearingDown) entry.status = reply.statusCode ?? null
      // Attach before streaming so upstream cancellations are recorded too.
      const complete = new Promise<void>((resolve, reject) => {
        reply.once('end', () => {
          if (!signal.aborted && !record?.tearingDown) {
            const completedAt = startupNow()
            transfer.upstreamCompleteAt = completedAt
            entry.upstreamMs = completedAt - requestAt
          }
          resolve()
        })
        reply.once('error', reject)
      })
      const writeBody = (chunk: Buffer) => {
        transfer.downstreamBodyBytes += chunk.length
        if (timing) {
          const at = startupNow()
          timing.downstreamFirstDataAt ??= at
          timing.downstreamLastDataAt = at
        }
        return res.write(chunk)
      }
      reply.on('data', (chunk: Buffer) => {
        if (signal.aborted || record?.tearingDown) return
        transfer.upstreamBodyBytes += chunk.length
        if (timing) {
          const at = startupNow()
          timing.upstreamFirstDataAt ??= at
          timing.upstreamLastDataAt = at
        }
      })
      if (injection && selectedFault.kind === 'delay') {
        const chunks: Buffer[] = []
        reply.on('data', (chunk: Buffer) => chunks.push(chunk))
        if (injection.bodyOnly) {
          writeHeaders(reply.statusCode!, responseHeaders(reply))
          holdStart = startupNow()
          await Promise.all([complete, delay(selectedFault.ms, undefined, { signal })])
        } else {
          await complete
          holdStart = startupNow()
          await delay(selectedFault.ms, undefined, { signal })
        }
        if (scopedFault) {
          // Node's integer timer can wake just before the requested elapsed time.
          const remaining = Math.ceil(holdStart + selectedFault.ms - startupNow())
          if (remaining > 0) await delay(remaining, undefined, { signal })
        }
        if (record?.tearingDown) return
        injection.delayEndAt = startupNow()
        injection.heldMs = injection.delayEndAt - holdStart
        injection.outcome = 'applied'
        if (!injection.bodyOnly) writeHeaders(reply.statusCode!, responseHeaders(reply))
        for (const chunk of chunks) writeBody(chunk)
        res.end()
      } else {
        writeHeaders(reply.statusCode!, responseHeaders(reply))
        trace?.reply(reply)
        if (timing) timing.downstreamDrainWaitMs = 0
        const resume = () => {
          if (timing?.downstreamBlockedAt != null) {
            timing.downstreamDrainWaitMs = (timing.downstreamDrainWaitMs ?? 0) + (startupNow() - timing.downstreamBlockedAt)
            timing.downstreamBlockedAt = null
          }
          reply.resume()
        }
        res.on('drain', resume)
        reply.on('data', (chunk: Buffer) => {
          if (!signal.aborted && !record?.tearingDown && !writeBody(chunk)) {
            if (timing) timing.downstreamBlockedAt = startupNow()
            reply.pause()
          }
        })
        reply.once('end', () => { if (!signal.aborted && !record?.tearingDown) res.end() })
        try {
          await complete
          trace?.registered(entry.upstreamMs)
        } finally {
          res.off('drain', resume)
        }
      }
    } catch (error) {
      if (signal.aborted || record?.tearingDown) return
      if (injection) injection.outcome = 'failed'
      failUpstream(record, entry, finish, error)
      if (!res.headersSent) {
        writeHeaders(502, {})
        res.end()
      } else if (!res.stream.destroyed) {
        res.stream.close(constants.NGHTTP2_INTERNAL_ERROR)
      }
      record?.stops.delete(release)
    }
  }

  return {
    origin, spkiHash, beginNavigation,
    appLogIds: timingCapture?.appLogIds,
    ...(diagnostic ? { diagnosticIdleSockets: upstreamPool.idleSockets } : {}),
    async close() {
      for (const socket of sockets) socket.destroy()
      upstreamPool.close()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}
