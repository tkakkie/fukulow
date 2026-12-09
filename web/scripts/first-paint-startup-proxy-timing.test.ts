import { once } from 'node:events'
import { connect, type OutgoingHttpHeaders } from 'node:http2'
import { createServer } from 'node:https'
import { expect, it } from 'vitest'
import { attachStartupAppTimings } from './first-paint-startup-app-timing.ts'
import { startStartupProxy } from './first-paint-startup-fault.ts'
import { startupProxyTls } from './first-paint-startup-tls.ts'

const appId = '1af31bda-0c70-4282-80f0-7cf246be054e'
const missing = '0183d693-a960-41d4-a567-5dfaea2965c0'
const ambiguous = 'c4498e26-e6d3-4207-8bf9-d98914678461'

it('records fresh and reused proxy sockets and joins exact app events without exporting response IDs', async () => {
  const upstream = createServer(startupProxyTls(), (req, res) => {
    const id = req.url === '/me' ? appId : req.url === '/ambiguous' ? ambiguous :
      req.url === '/missing' ? missing : 'token-do-not-retain'
    res.writeHead(200, { 'X-Request-Id': id, 'Content-Encoding': 'br', 'Set-Cookie': 'cookie-do-not-retain=1' })
    res.end('body')
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('Missing test server address')
  const url = new URL(`https://localhost:${address.port}`)
  async function capture(tracing: boolean) {
    const proxy = await startStartupProxy(url, { kind: 'none' }, undefined, undefined, 'first-only', tracing)
    const browserLeg = connect(proxy.origin, { rejectUnauthorized: false })
    try {
      const navigation = proxy.beginNavigation()
      const responses = []
      for (const path of ['/me', '/ambiguous', '/missing', '/other']) {
        const request = browserLeg.request({ ':path': path })
        const response = once(request, 'response')
        let body = ''
        for await (const chunk of request) body += chunk
        const [headers] = await response as [OutgoingHttpHeaders]
        responses.push({ ...headers, date: null, body })
      }
      return { ...navigation.end(), responses, ids: proxy.appLogIds }
    } finally {
      browserLeg.destroy()
      await proxy.close()
    }
  }
  try {
    const enabled = await capture(true)
    const disabled = await capture(false)
    expect(enabled.responses).toEqual(disabled.responses)
    function registered(capture: typeof enabled) {
      return capture.proxyRequests.map(({ status, outcome, path, transfer }) => ({
        status, outcome, path, upstream: transfer?.upstreamBodyBytes, downstream: transfer?.downstreamBodyBytes,
      }))
    }
    expect(registered(enabled)).toEqual(registered(disabled))
    expect(disabled.proxyRequests.every((request) => request.timing === undefined)).toBe(true)
    expect(enabled.injections).toEqual(disabled.injections)
    expect(enabled.transportErrors).toEqual(disabled.transportErrors)
    expect(enabled.heldRequests).toBe(disabled.heldRequests)
    const [first, reused] = enabled.proxyRequests
    const timing = first.timing!
    expect(timing).toMatchObject({ encoding: 'br', upstreamReused: false, downstreamReused: false, upstreamStatus: 200 })
    expect(reused.timing).toMatchObject({
      downstreamConnection: timing.downstreamConnection, downstreamReused: true, upstreamSocket: timing.upstreamSocket,
      upstreamReused: true, tcpConnectedAt: null, tlsConnectedAt: null,
    })
    const stamps = [first.transfer!.upstreamDispatchAt, timing.socketAssignedAt, timing.tcpConnectedAt,
      timing.tlsConnectedAt, timing.requestFlushedAt, timing.upstreamHeadersAt, timing.upstreamFirstDataAt,
      timing.upstreamLastDataAt, first.transfer!.upstreamCompleteAt]
    expect(stamps.every((at, i) => at !== null && (i === 0 || at >= stamps[i - 1]!))).toBe(true)
    const completed = (id: string, ms: number) => JSON.stringify({
      target: 'fukulow', fields: { event: 'http_completed' }, span: {
        name: 'http_request', method: 'GET', status: 200, request_id: id, duration_ms: ms,
      },
    })
    attachStartupAppTimings(enabled.proxyRequests, enabled.ids!, () => [
      completed(appId, 4.5), completed(ambiguous, 3), completed(ambiguous, 4),
    ].join('\n'))
    expect(enabled.proxyRequests.map(({ timing }) => timing?.appHandler)).toEqual([
      { coverage: 'measured', durationMs: 4.5 }, { coverage: 'ambiguous' }, { coverage: 'unavailable' }, undefined,
    ])
    expect(JSON.stringify(enabled.proxyRequests)).not.toMatch(/do-not-retain|request_id|appLogKey|1af31bda/)
  } finally {
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()))
  }
})
