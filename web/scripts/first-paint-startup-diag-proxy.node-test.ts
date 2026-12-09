import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, constants, type ClientHttp2Session, type OutgoingHttpHeaders } from 'node:http2'
import { createServer } from 'node:https'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { diagnosticProxy } from './first-paint-startup-diag-proxy.ts'
import { startStartupProxy } from './first-paint-startup-fault.ts'
import { startupProxyTls } from './first-paint-startup-tls.ts'

async function fixture(t: TestContext) {
  const server = createServer(startupProxyTls(), (req, res) => {
    if (req.url === '/hold') {
      res.writeHead(200).flushHeaders()
      return
    }
    if (req.url === '/slow') {
      res.end(Buffer.alloc(2 * 1024 * 1024))
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'session=server-secret' })
    res.end('payload-secret')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = new URL(`https://localhost:${address.port}`)
  const diag = diagnosticProxy(base)
  const proxy = await startStartupProxy(base, { kind: 'none' }, undefined, diag)
  const legacy = await startStartupProxy(base, { kind: 'none' })
  const client = connect(proxy.origin, { rejectUnauthorized: false })
  const defaultClient = connect(legacy.origin, { rejectUnauthorized: false })
  t.after(async () => {
    client.destroy()
    defaultClient.destroy()
    await proxy.close()
    await legacy.close()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  return { diag, proxy, legacy, client, defaultClient }
}

async function load(client: ClientHttp2Session, path: string, fields: OutgoingHttpHeaders = {}) {
  const stream = client.request({ ':path': path, ...fields })
  const headers = once(stream, 'response')
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return { headers: (await headers)[0], body: Buffer.concat(chunks).toString() }
}

test('fresh and reused TLS sockets report phases while default output retains its schema and bytes', async t => {
  const f = await fixture(t)
  const scope = f.diag.begin('capture')
  const old = f.legacy.beginNavigation()
  const basic = await load(f.defaultClient, '/api/v1/me')
  const first = await load(f.client, '/api/v1/me', { cookie: 'secret-cookie', authorization: 'secret-auth' })
  await load(f.client, '/api/v1/me')
  await scope.settle(AbortSignal.timeout(1000))
  assert.deepEqual({ ...first.headers, date: null }, { ...basic.headers, date: null })
  assert.equal(first.body, basic.body)
  assert.deepEqual(Object.keys(old.end()), ['proxyRequests', 'injections', 'transportErrors', 'heldRequests'])
  assert.equal(f.legacy.diagnosticIdleSockets, undefined)
  const capture = scope.end()
  const [fresh, reused] = capture.hops
  assert.equal(capture.unfinished, 0)
  assert.equal(fresh.reused, false)
  assert.equal(reused.reused, true)
  assert.equal(fresh.protocol, 'h2')
  assert.equal(fresh.upstreamProtocol, 'http/1.1')
  assert.equal(fresh.socketId, reused.socketId)
  assert.equal(fresh.incomingId, reused.incomingId)
  assert.notEqual(fresh.streamId, reused.streamId)
  const stamps = [fresh.arrival, fresh.dispatch, fresh.assigned, fresh.tcp, fresh.tls, fresh.headersAt, fresh.firstData, fresh.end, fresh.finish]
  assert.ok(stamps.every((at, i) => at !== null && (!i || at >= (stamps[i - 1] ?? Infinity))), stamps.join(','))
  assert.equal(reused.tcp, null)
  assert.equal(reused.tls, null)
  assert.equal(fresh.upstreamBytes, Buffer.byteLength(basic.body))
  assert.doesNotMatch(JSON.stringify(capture), /secret|authorization|cookie/)
})

test('slow drain and aborted work are bounded and accounted for', async t => {
  const { diag, client } = await fixture(t)
  const scope = diag.begin('capture')
  const slow = client.request({ ':path': '/slow' })
  await once(slow, 'response')
  await delay(30)
  for await (const _ of slow) { /* Drain only after the proxy sees backpressure. */ }
  const aborted = client.request({ ':path': '/hold' })
  await once(aborted, 'response')
  aborted.close(constants.NGHTTP2_CANCEL)
  await scope.settle(AbortSignal.timeout(1000))
  const { hops, unfinished } = scope.end()
  assert.equal(unfinished, 0)
  assert.equal(hops[0].upstreamBytes, 2 * 1024 * 1024)
  assert.ok(hops[0].writeWaits.some(wait => wait.end > wait.start))
  assert.equal(hops[1].aborted, true)
  assert.equal(hops[1].end, null)
})

test('synthetic document is one shot at the exact top-level URL', async t => {
  const { diag, client } = await fixture(t)
  const scope = diag.begin('capture')
  scope.document('/', '<title>synthetic</title>')
  const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }
  assert.equal((await load(client, '/', { ...nav, 'sec-fetch-dest': 'iframe' })).body, 'payload-secret')
  assert.equal((await load(client, '/?other=1', nav)).body, 'payload-secret')
  const doc = await load(client, '/', nav)
  assert.equal(doc.headers['cache-control'], 'no-store')
  assert.equal(doc.body, '<title>synthetic</title>')
  assert.equal((await load(client, '/', nav)).body, 'payload-secret')
  await scope.settle(AbortSignal.timeout(1000))
  assert.equal(scope.end().hops.filter(hop => hop.synthetic).length, 1)
})
