import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createConnection, createServer as createTcpServer, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { expect, it } from 'vitest'
import { PROXY_RTT_TOLERANCE_MS, verifyProxyDelay } from './first-paint-delay-proxy-check.ts'
import { startDelayProxy } from './first-paint-delay-proxy.ts'
import { proxySetupFailure } from './first-paint-switch-back-cells.ts'

async function withEchoServer(test: (port: number) => Promise<void>) {
  const server = createServer((_req, res) => res.end('ok'))
  const upgrades = new Set<Duplex>()
  server.on('upgrade', (req, socket) => {
    upgrades.add(socket)
    socket.once('close', () => upgrades.delete(socket))
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket',
      `Sec-WebSocket-Accept: ${accept}`, '', ''].join('\r\n'))
    let pending = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 14) {
        const frame = pending.subarray(0, 14)
        pending = pending.subarray(14)
        if (frame[0] !== 0x89 || frame[1] !== 0x88) return socket.destroy()
        const payload = frame.subarray(6).map((byte, i) => byte ^ frame[2 + i % 4]!)
        socket.write(Buffer.concat([Buffer.of(0x8a, payload.length), payload]))
      }
    })
    socket.on('error', () => socket.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test echo server address')
  try {
    await test(address.port)
  } finally {
    for (const socket of upgrades) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

it('adds 0, 80 and 250 ms to HTTP and to WebSocket frames, including changes on an open connection', async () => {
  await withEchoServer(async (port) => {
    const proxy = await startDelayProxy(port)
    try {
      for (const rtt of [0, 80, 250, 0]) {
        const check = await verifyProxyDelay(proxy, rtt, { baseUrl: `http://localhost:${proxy.port}`, wsPath: '/ws' })
        expect(check).toMatchObject({ rttMs: rtt, bandwidth: 'unlimited', passed: true })
        expect(Math.abs(check.http.addedMs! - rtt)).toBeLessThanOrEqual(check.toleranceMs)
        expect(Math.abs(check.websocket.addedMs! - rtt)).toBeLessThanOrEqual(check.toleranceMs)
        expect(proxySetupFailure(check)).toBeNull()
      }
    } finally {
      await proxy.close()
    }
  })
}, 10_000)

it('invalidates setup if either protocol misses the tolerance', async () => {
  await withEchoServer(async (port) => {
    const proxy = await startDelayProxy(port)
    try {
      const check = await verifyProxyDelay({ ...proxy, setRtt() {} }, 80, {
        baseUrl: `http://localhost:${proxy.port}`, wsPath: '/ws',
      })
      expect(check).toMatchObject({ http: { passed: false }, websocket: { passed: false }, passed: false })
      expect(proxySetupFailure({ ...check, http: { ...check.http, passed: true } })).toBe('proxy_self_test_failed')
      expect(proxySetupFailure({ ...check, websocket: { ...check.websocket, passed: true } })).toBe('proxy_self_test_failed')
    } finally {
      await proxy.close()
    }
  })
})

it.each(['client', 'upstream'] as const)('delivers the full delayed reply when %s half-closes first', async (first) => {
  let upstream: Socket | undefined
  const server = createTcpServer({ allowHalfOpen: true, noDelay: true }, (socket) => { upstream = socket })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test TCP server address')
  const proxy = await startDelayProxy(address.port)
  const connected = once(server, 'connection')
  const client = createConnection({ host: '127.0.0.1', port: proxy.port, allowHalfOpen: true, noDelay: true })
  try {
    await Promise.all([connected, once(client, 'connect')])
    if (!upstream) throw new Error('Missing upstream connection')
    const initiator = first === 'client' ? client : upstream
    const responder = first === 'client' ? upstream : client
    const request: Buffer[] = []
    const reply: Buffer[] = []
    responder.on('data', (bytes: Buffer) => request.push(bytes))
    responder.once('end', () => {
      responder.write('reply ')
      responder.end('payload')
    })
    initiator.on('data', (bytes: Buffer) => reply.push(bytes))
    const replyEnded = once(initiator, 'end', { signal: AbortSignal.timeout(3_000) })

    const rttMs = 80
    proxy.setRtt(rttMs)
    const started = performance.now()
    initiator.end('request payload')
    await replyEnded
    const elapsed = performance.now() - started

    expect(Buffer.concat(request).toString()).toBe('request payload')
    expect(Buffer.concat(reply).toString()).toBe('reply payload')
    expect(Math.abs(elapsed - rttMs)).toBeLessThanOrEqual(PROXY_RTT_TOLERANCE_MS)
  } finally {
    client.destroy()
    upstream?.destroy()
    await proxy.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
