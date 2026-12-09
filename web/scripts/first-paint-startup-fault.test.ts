import { once } from 'node:events'
import { createServer, IncomingMessage, type ClientRequest } from 'node:http'
import { connect, constants, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http2'
import { request } from 'node:https'
import { brotliCompressSync } from 'node:zlib'
import { Socket } from 'node:net'
import { expect, it, vi } from 'vitest'
import { startupCaptureConfig } from './first-paint-startup-cells.ts'
import { parseStartupFault, startStartupProxy, type StartupFaultMode, type StartupFaultTarget } from './first-paint-startup-fault.ts'
import { treatmentFailures } from './first-paint-startup-treatment.ts'
import * as upstreamModule from './first-paint-startup-upstream.ts'

const compressed = brotliCompressSync(Buffer.from('original Brotli bytes'))
const path = '/api/v1/orgs/a/startup?channel_id=b'

async function fixture(raw: string, target?: StartupFaultTarget, mode?: StartupFaultMode, heldPath = '/hold', requestTracing = false) {
  const calls: string[] = []
  const requests: IncomingMessage[] = []
  let releaseHold = () => {}
  const server = createServer(async (req, res) => {
    calls.push(req.url ?? '')
    requests.push(req)
    if (req.url === heldPath) {
      releaseHold = () => res.end('still open')
      if (heldPath === '/hold') res.writeHead(200).flushHeaders()
      return
    }
    if (req.url === '/compressed') {
      res.writeHead(200, { 'Cache-Control': 'public, max-age=123', ETag: '"untouched-Tag"', 'Content-Encoding': 'br',
        'Set-Cookie': ['one=a; Secure; HttpOnly', 'two=b; SameSite=Strict'] })
      res.end(compressed)
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.writeHead(req.url === '/missing' ? 404 : 200, { 'Cache-Control': 'max-age=600' })
    res.end(chunks.length ? Buffer.concat(chunks) : 'upstream')
  })
  const peers = new Set<Socket>()
  server.on('upgrade', (req, socket, head) => {
    const peer = socket as Socket
    peers.add(peer)
    peer.once('close', () => peers.delete(peer))
    calls.push(`upgrade ${req.url} ${req.headers.origin}`)
    requests.push(req)
    if (req.url === heldPath) return
    if (req.headers.origin !== `https://${req.headers.host}` || req.headers.cookie !== 'session=fixture') {
      peer.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    peer.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    if (head.length) peer.write(head)
    peer.pipe(peer)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing upstream address')
  const upstream = new URL(`http://127.0.0.1:${address.port}`)
  const fault = parseStartupFault(raw)!
  const proxy = await startStartupProxy(upstream, fault, target, undefined, mode, requestTracing)
  const client = connect(proxy.origin, { rejectUnauthorized: false })
  const open = (path: string, headers: OutgoingHttpHeaders = {}) => client.request({ ':path': path, ...headers })
  async function fetch(path: string, options: { method?: string; body?: string; headers?: OutgoingHttpHeaders } = {}) {
    const stream = open(path, { ':method': options.method ?? 'GET', ...options.headers })
    const response = new Promise<IncomingHttpHeaders>((resolve, reject) => {
      stream.once('response', resolve)
      stream.once('error', reject)
      stream.once('close', () => reject(new Error('Stream closed before response headers')))
    })
    stream.end(options.body)
    const [headers, raw] = await Promise.all([
      response, (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of stream) chunks.push(chunk)
        return Buffer.concat(chunks)
      })(),
    ])
    return { status: headers[':status'], headers, raw, text: () => raw.toString(), json: () => JSON.parse(raw.toString()) }
  }
  return {
    calls, requests, fault, proxy, open, fetch, releaseHold: () => releaseHold(),
    async close() {
      client.destroy()
      await proxy.close()
      for (const peer of peers) peer.destroy()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}

it('leaves the legacy measurement and report branch selected when unset', () => {
  expect(startupCaptureConfig({ FIRST_PAINT_SCENARIO: 'switch-back' })).toBeUndefined()
})

it('holds only Timeline body bytes for #1487 and restores identical default proxy treatment', async () => {
  const test = await fixture('none')
  try {
    const timeline = '/api/v1/orgs/a/initial-timeline?channel_id=b'
    const list = '/api/v1/orgs/a/startup?timeline=false'
    const untreated = async () => {
      const nav = test.proxy.beginNavigation()
      const response = await test.fetch(timeline)
      const evidence = nav.end()
      expect(evidence.injections).toEqual([])
      expect(evidence.transportErrors).toEqual([])
      return { body: response.text(), status: response.status, requests: evidence.proxyRequests.map(({ path, outcome }) => ({ path, outcome })) }
    }
    const before = await untreated()
    const nav = test.proxy.beginNavigation('list-first')
    const stream = test.open(timeline)
    const headers = once(stream, 'response')
    const body = once(stream, 'data')
    const ended = once(stream, 'end')
    stream.end()
    await headers
    expect(await (await test.fetch(list)).text()).toBe('upstream')
    expect((await body)[0].toString()).toBe(before.body)
    await ended
    const evidence = nav.end()
    expect(evidence.injections).toMatchObject([{ fault: { kind: 'delay', ms: 300 }, bodyOnly: true, outcome: 'applied' }])
    const [t, l] = evidence.proxyRequests
    expect(t.headersAt!).toBeLessThan(t.bodyEndAt!)
    expect(l.bodyEndAt!).toBeLessThan(t.bodyEndAt!)
    expect(await untreated()).toEqual(before)
  } finally {
    await test.close()
  }
})

it.each(['delay:-5', 'delay:1.2', 'delay:99999999999', 'status:404', 'abort', ''])('rejects %j', (fault) => {
  expect(() => parseStartupFault(fault)).toThrow('FIRST_PAINT_STARTUP_FAULT')
})

it('opts into capture without intercepting requests for an explicit none control', async () => {
  const test = await fixture('none')
  try {
    const nav = test.proxy.beginNavigation()
    expect(await (await test.fetch(path)).text()).toBe('upstream')
    const evidence = nav.end()
    expect(evidence.injections).toEqual([])
    expect(evidence.proxyRequests[0]).toMatchObject({
      path, status: 200, outcome: 'response', upstreamMs: expect.any(Number), proxyMs: expect.any(Number),
    })
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
    expect(treatmentFailures(evidence, { kind: 'hang' })).toEqual(['fault_not_applied'])
  } finally {
    await test.close()
  }
})

it('delays the real response by the selected duration after it arrives', async () => {
  const test = await fixture('delay:20')
  try {
    const nav = test.proxy.beginNavigation()
    const response = await test.fetch(path)
    expect(await response.text()).toBe('upstream')
    expect(response.headers['cache-control']).toBe('max-age=600')
    const evidence = nav.end()
    expect(evidence.injections[0]).toMatchObject({
      fault: { kind: 'delay', ms: 20 }, outcome: 'applied', heldMs: expect.any(Number),
    })
    expect(evidence.injections[0].heldMs).toBeGreaterThanOrEqual(19)
    expect(evidence.proxyRequests[0].upstreamMs).toBeGreaterThan(0)
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
  } finally {
    await test.close()
  }
})

it.each([
  ['status:500', 500, { error: 'internal_error' }, null],
  ['status:503', 503, { error: 'service_unavailable' }, '1'],
  ['invalid', 200, { channel_list: {} }, null],
] as const)('injects %s only on the first startup request', async (fault, status, body, retryAfter) => {
  const test = await fixture(fault)
  try {
    expect(await (await test.fetch(path)).text()).toBe('upstream')
    const nav = test.proxy.beginNavigation()
    const other = await test.fetch('/missing', { method: 'POST', body: 'payload' })
    expect(other.status).toBe(404)
    expect(await other.text()).toBe('payload')
    const first = await test.fetch(path)
    expect(first.status).toBe(status)
    expect(first.headers['retry-after'] ?? null).toBe(retryAfter)
    expect(await first.json()).toEqual(body)
    expect(await (await test.fetch(path)).text()).toBe('upstream')
    const evidence = nav.end()
    expect(evidence.injections).toHaveLength(1)
    expect(evidence.injections[0].requestIndex).toBe(1)
    expect(test.calls).toEqual([path, '/missing', path])
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
  } finally {
    await test.close()
  }
})

it('resets only the startup HTTP/2 stream and leaves a concurrent stream on the same connection intact', async () => {
  const test = await fixture('reset')
  try {
    const nav = test.proxy.beginNavigation()
    const held = test.open('/hold')
    const headers = once(held, 'response')
    held.end()
    await headers
    const reset = test.open(path)
    const resetError = once(reset, 'error')
    reset.end()
    const [error] = await resetError
    expect(error.code).toBe('ERR_HTTP2_STREAM_ERROR')
    expect(reset.rstCode).toBe(constants.NGHTTP2_INTERNAL_ERROR)
    expect(held.closed).toBe(false)
    test.releaseHold()
    const chunks = []
    for await (const chunk of held) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString()).toBe('still open')
    expect((await test.fetch(path)).text()).toBe('upstream')
    const evidence = nav.end()
    expect(evidence.proxyRequests[1]).toMatchObject({
      outcome: 'reset', upstreamMs: null, headersAt: null, bodyEndAt: null,
    })
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
  } finally {
    await test.close()
  }
})

it('keeps the browser headers, repeated cookies and Brotli wire bytes', async () => {
  const test = await fixture('none')
  try {
    const nav = test.proxy.beginNavigation()
    const response = await test.fetch('/compressed', { headers: {
      ':authority': 'localhost:1234', origin: 'https://localhost:1234', cookie: 'one=a; two=b', 'accept-encoding': 'br, gzip;q=0.5',
    } })
    expect(test.requests[0].headers).toMatchObject({
      host: 'localhost:1234', origin: 'https://localhost:1234', cookie: 'one=a; two=b', 'accept-encoding': 'br, gzip;q=0.5',
    })
    expect(response.headers).toMatchObject({
      'cache-control': 'public, max-age=123', etag: '"untouched-Tag"', 'content-encoding': 'br',
      'set-cookie': ['one=a; Secure; HttpOnly', 'two=b; SameSite=Strict'],
    })
    expect(response.raw).toEqual(compressed)
    const [record] = nav.end().proxyRequests
    expect(record.headersAt).toBeGreaterThanOrEqual(record.startAt)
    expect(record.bodyEndAt).toBeGreaterThanOrEqual(record.headersAt!)
  } finally {
    await test.close()
  }
})

it('records a client-canceled hang before navigation teardown', async () => {
  const test = await fixture('hang')
  try {
    const nav = test.proxy.beginNavigation()
    const stream = test.open(path)
    const onResponse = vi.fn()
    stream.once('response', onResponse)
    stream.end()
    await vi.waitFor(() => expect(nav.injections[0]?.outcome).toBe('pending'))

    // The #1173 fallback cancels the HTTP/2 stream while startup headers are still held.
    stream.close(constants.NGHTTP2_CANCEL)
    await vi.waitFor(() => expect(nav.proxyRequests[0].outcome).not.toBe('pending'))
    expect(onResponse).not.toHaveBeenCalled()
    expect(test.calls).toEqual([])
    expect(nav).toMatchObject({
      injections: [{ outcome: 'released', heldMs: expect.any(Number) }],
      proxyRequests: [{ outcome: 'client-abort', status: null, headersAt: null, bodyEndAt: null }],
    })
    const evidence = nav.end()
    expect(evidence.heldRequests).toBe(0)
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
  } finally {
    await test.close()
  }
})

it('records a client-canceled delay before navigation teardown', async () => {
  const test = await fixture('delay:9000')
  try {
    const nav = test.proxy.beginNavigation()
    const stream = test.open(path)
    const onResponse = vi.fn()
    stream.once('response', onResponse)
    stream.end()
    await vi.waitFor(() => expect(nav.proxyRequests[0]?.upstreamMs).toBeGreaterThan(0))

    stream.close(constants.NGHTTP2_CANCEL)
    await vi.waitFor(() => expect(nav.proxyRequests[0].outcome).not.toBe('pending'))
    expect(onResponse).not.toHaveBeenCalled()
    expect(nav.proxyRequests[0]).toMatchObject({ outcome: 'client-abort', headersAt: null, bodyEndAt: null })
    expect(nav.injections[0]).toMatchObject({ outcome: 'applied', delayEndAt: null, heldMs: expect.any(Number) })
    expect(nav.stops.size).toBe(0)
    const evidence = nav.end()
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
  } finally {
    await test.close()
  }
})

it.each(['client abort', 'teardown'])('ignores buffered upstream events after %s', async (boundary) => {
  const startupUpstream = upstreamModule.startupUpstream
  let target: ClientRequest | undefined
  const upstream = vi.spyOn(upstreamModule, 'startupUpstream').mockImplementation((url) => {
    const pool = startupUpstream(url)
    return { ...pool, request: (req) => target = pool.request(req) }
  })
  const test = await fixture('delay:9000', undefined, undefined, path).finally(() => upstream.mockRestore())
  let restoreDestroy: (() => void) | undefined
  try {
    const nav = test.proxy.beginNavigation()
    const stream = test.open(path).end()
    await vi.waitFor(() => expect(test.calls).toEqual([path]))
    if (!target) throw new Error('Missing upstream request')
    const request = target
    // Keep the upstream request open so the test can deliver the buffered callbacks.
    const destroy = vi.spyOn(request, 'destroy').mockReturnValue(request)
    restoreDestroy = () => destroy.mockRestore()
    const [entry] = nav.proxyRequests
    if (boundary === 'client abort') {
      stream.close(constants.NGHTTP2_CANCEL)
      await vi.waitFor(() => expect(entry.outcome).toBe('client-abort'))
    } else {
      nav.beginTeardown()
    }

    // Deliver callbacks in the late order independently of socket scheduling.
    const reply = new IncomingMessage(new Socket())
    reply.statusCode = 200
    expect(request.emit('response', reply)).toBe(true)
    await Promise.resolve()
    expect(reply.emit('data', Buffer.from('late bytes'))).toBe(true)
    expect(reply.emit('end')).toBe(true)

    expect(nav.end().proxyRequests[0]).toMatchObject({
      outcome: boundary === 'client abort' ? 'client-abort' : 'released',
      status: null, upstreamMs: null,
      transfer: { upstreamDispatchAt: expect.any(Number), upstreamCompleteAt: null, upstreamBodyBytes: 0, downstreamBodyBytes: 0 },
    })
  } finally {
    restoreDestroy?.()
    target?.destroy()
    await test.close()
  }
})

it('releases a hang at the end of the navigation', async () => {
  const test = await fixture('hang')
  try {
    const nav = test.proxy.beginNavigation()
    const reply = test.fetch(path).catch((error) => error)
    await vi.waitFor(() => expect(nav.injections).toHaveLength(1))
    expect(nav.injections[0].outcome).toBe('pending')
    const evidence = nav.end()
    expect(await reply).toBeInstanceOf(Error)
    expect(evidence).toMatchObject({ heldRequests: 0, injections: [{ outcome: 'released' }] })
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
  } finally {
    await test.close()
  }
})

it('forwards a WebSocket upgrade and traffic in both directions', async () => {
  const test = await fixture('hang')
  try {
    const nav = test.proxy.beginNavigation()
    const client = request(new URL('/ws', test.proxy.origin), { rejectUnauthorized: false, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', Origin: test.proxy.origin, Cookie: 'session=fixture',
    } })
    client.end()
    const [response, socket] = await once(client, 'upgrade')
    expect(response.statusCode).toBe(101)
    socket.write('bytes')
    expect(String((await once(socket, 'data'))[0])).toBe('bytes')
    expect(test.calls).toEqual([`upgrade /ws ${test.proxy.origin}`])
    expect(test.requests[0].headers.host).toBe(new URL(test.proxy.origin).host)
    expect(nav.end()).toMatchObject({ injections: [], proxyRequests: [{ upgrade: true, status: 101 }] })
    socket.destroy()
  } finally {
    await test.close()
  }
})

it.each(['accepted headers', 'rejected headers', 'rejected body'])(
  'keeps late upgrade %s out of request timings during teardown', async (lateEvent) => {
    const startupUpstream = upstreamModule.startupUpstream
    let target: ClientRequest | undefined
    const upstream = vi.spyOn(upstreamModule, 'startupUpstream').mockImplementation((url) => {
      const pool = startupUpstream(url)
      return { ...pool, request: (req) => target = pool.request(req) }
    })
    const test = await fixture('none', undefined, undefined, '/hold', true).finally(() => upstream.mockRestore())
    const client = request(new URL('/hold', test.proxy.origin), { rejectUnauthorized: false, headers: {
      Connection: 'Upgrade', Upgrade: 'websocket',
    } })
    // The proxy closes the downstream socket when the navigation ends.
    client.on('error', () => {})
    try {
      const nav = test.proxy.beginNavigation()
      client.end()
      await vi.waitFor(() => expect(test.calls).toEqual(['upgrade /hold undefined']))
      if (!target) throw new Error('Missing upstream upgrade request')

      // Deliver buffered callbacks in a fixed order independently of socket scheduling.
      const reply = new IncomingMessage(new Socket())
      reply.statusCode = lateEvent === 'accepted headers' ? 101 : 403
      reply.statusMessage = 'Forbidden'
      if (lateEvent === 'rejected body') target.emit('response', reply)
      nav.beginTeardown()
      if (lateEvent === 'accepted headers') target.emit('upgrade', reply, reply.socket, Buffer.alloc(0))
      else if (lateEvent === 'rejected headers') target.emit('response', reply)
      else expect(reply.emit('data', Buffer.from('late bytes'))).toBe(true)

      const headersRecorded = lateEvent === 'rejected body'
      expect(nav.end().proxyRequests).toMatchObject([{
        upgrade: true, headersAt: headersRecorded ? expect.any(Number) : null,
        status: headersRecorded ? 403 : null,
        timing: {
          upstreamHeadersAt: headersRecorded ? expect.any(Number) : null,
          upstreamStatus: headersRecorded ? 403 : null,
          upstreamFirstDataAt: null, upstreamLastDataAt: null,
          downstreamFirstDataAt: null, downstreamLastDataAt: null,
        },
        transfer: { upstreamBodyBytes: 0, downstreamBodyBytes: 0 },
      }])
    } finally {
      client.destroy()
      await test.close()
    }
  },
)

it('releases an unfinished delay when the observation ends with no Timeline', async () => {
  const test = await fixture('delay:9000')
  try {
    const nav = test.proxy.beginNavigation()
    const reply = test.fetch(path).catch((error) => error)
    await vi.waitFor(() => expect(nav.proxyRequests[0]?.upstreamMs).toBeGreaterThan(0))
    const evidence = nav.end()
    expect(await reply).toBeInstanceOf(Error)
    expect(evidence).toMatchObject({ heldRequests: 0, injections: [{ outcome: 'applied', delayEndAt: null }] })
    expect(treatmentFailures(evidence, test.fault)).toEqual([])
  } finally {
    await test.close()
  }
})

it.each(['', '?channel_id=b'])('injects a T delay only on the first matching GET (%s)', async (query) => {
  const test = await fixture('delay:20', 'timeline')
  try {
    const nav = test.proxy.beginNavigation()
    const timeline = `/api/v1/orgs/a/initial-timeline${query}`
    await test.fetch('/api/v1/orgs/a/startup?timeline=false')
    await test.fetch(timeline, { method: 'POST' })
    await test.fetch(timeline)
    await test.fetch(timeline)
    const evidence = nav.end()
    expect(evidence.injections).toHaveLength(1)
    expect(evidence.injections[0]).toMatchObject({ requestIndex: 2, outcome: 'applied' })
    expect(treatmentFailures(evidence, test.fault, 'timeline')).toEqual([])
    expect(treatmentFailures(evidence, test.fault, 'list')).toEqual(['fault_not_applied'])
  } finally {
    await test.close()
  }
})

it.each(['hang', 'delay:1000'])('applies %s to two concurrent T streams and records abort and teardown individually', async (fault) => {
  const test = await fixture(fault, 'timeline', 'all-matching-T')
  try {
    const nav = test.proxy.beginNavigation()
    const path = '/api/v1/orgs/a/initial-timeline'
    const stream = (id: number, reason: string) => test.open(path, {
      'x-fukulow-timeline-read-id': `tl-${id}`, 'x-fukulow-timeline-read-attempt': String(id),
      'x-fukulow-timeline-read-reason': reason,
    })
    const original = stream(1, 'initial')
    const grace = stream(2, 'headers-grace')
    const onResponse = vi.fn()
    original.once('response', onResponse).end()
    grace.once('response', onResponse).end()
    await vi.waitFor(() => expect(nav.injections.map(({ requestIndex }) => requestIndex)).toEqual([0, 1]))
    if (fault.startsWith('delay')) {
      await vi.waitFor(() => expect(nav.proxyRequests.every(({ transfer }) => transfer?.upstreamBodyBytes === 8 &&
        transfer?.upstreamCompleteAt !== null)).toBe(true))
    } else expect(test.calls).toEqual([])
    grace.close(constants.NGHTTP2_CANCEL)
    await vi.waitFor(() => expect(nav.proxyRequests[1].outcome).toBe('client-abort'))
    nav.beginTeardown()
    original.close(constants.NGHTTP2_CANCEL)
    const evidence = nav.end()
    expect(onResponse).not.toHaveBeenCalled()
    expect(evidence.heldRequests).toBe(0)
    expect(evidence.proxyRequests).toMatchObject([
      { timeline: { requestId: 'tl-1', reason: 'initial' }, outcome: 'released', transfer: { downstreamBodyBytes: 0 } },
      { timeline: { requestId: 'tl-2', reason: 'headers-grace' }, outcome: 'client-abort', transfer: { downstreamBodyBytes: 0 } },
    ])
    expect(treatmentFailures(evidence, test.fault, 'timeline', 'all-matching-T')).toEqual([])
    expect(treatmentFailures(evidence, test.fault, 'timeline', 'first-only')).toEqual(['fault_not_applied'])
    expect(treatmentFailures({ ...evidence, injections: evidence.injections.slice(0, 1) }, test.fault, 'timeline', 'all-matching-T'))
      .toEqual(['fault_not_applied'])
  } finally {
    await test.close()
  }
})

it('records dispatch, completion and encoded bytes for both held and streamed replies', async () => {
  const test = await fixture('delay:20', 'timeline')
  try {
    const nav = test.proxy.beginNavigation()
    const path = '/api/v1/orgs/a/initial-timeline'
    await test.fetch(path)
    await test.fetch(path)
    const evidence = nav.end()
    expect(evidence.injections).toHaveLength(1)
    for (const request of evidence.proxyRequests) {
      expect(request.transfer).toMatchObject({ upstreamBodyBytes: 8, downstreamBodyBytes: 8 })
      expect(request.transfer!.upstreamDispatchAt!).toBeGreaterThanOrEqual(request.startAt)
      expect(request.bodyEndAt!).toBeGreaterThanOrEqual(request.transfer!.upstreamCompleteAt!)
    }
    expect(evidence.proxyRequests[0].transfer!.upstreamCompleteAt!).toBeLessThan(evidence.proxyRequests[0].headersAt!)
    expect(treatmentFailures(evidence, test.fault, 'timeline')).toEqual([])
  } finally {
    await test.close()
  }
})
