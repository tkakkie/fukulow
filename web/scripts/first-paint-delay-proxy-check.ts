// Verify steady-state HTTP and WebSocket RTT through the same proxy used by the browser.
import { createHash, randomBytes } from 'node:crypto'
import { Agent as HttpAgent, request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'
import type { DelayProxy } from './first-paint-delay-proxy.ts'

const TIMEOUT_MS = 5_000
export const PROXY_RTT_TOLERANCE_MS = 25
const SAMPLES = 3

type ProbeOptions = {
  baseUrl: string
  wsPath: string
  cookie?: string
}

type ProtocolCheck = {
  baselineMs: number | null
  delayedMs: number | null
  addedMs: number | null
  passed: boolean
  error?: string
}

export function checkAddedRtt(baselineMs: number, delayedMs: number, rttMs: number): ProtocolCheck {
  const addedMs = delayedMs - baselineMs
  return { baselineMs, delayedMs, addedMs, passed: Math.abs(addedMs - rttMs) <= PROXY_RTT_TOLERANCE_MS }
}

function transport(baseUrl: string) {
  const url = new URL(baseUrl)
  const tls = url.protocol === 'https:'
  return {
    request: tls ? httpsRequest : httpRequest,
    options: {
      host: '127.0.0.1',
      port: Number(url.port),
      servername: url.hostname,
      rejectUnauthorized: false, // The disposable server uses a local certificate.
      timeout: TIMEOUT_MS,
    },
    agent: tls ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true }),
    origin: url.origin,
  }
}

function healthRoundTrip(client: ReturnType<typeof transport>): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = client.request({
      ...client.options, agent: client.agent, path: '/api/v1/health', headers: { Host: new URL(client.origin).host },
    }, (res) => {
      res.setEncoding('utf8')
      let body = ''
      res.on('data', (chunk: string) => { body += chunk })
      res.on('error', reject)
      res.on('end', () => {
        if (res.statusCode === 200 && body === 'ok') resolve()
        else reject(new Error(`Health probe failed with status ${res.statusCode}`))
      })
    })
    req.on('timeout', () => req.destroy(new Error('HTTP probe timed out')))
    req.on('error', reject)
    req.end()
  })
}

function openWebSocket(client: ReturnType<typeof transport>, options: ProbeOptions): Promise<{
  socket: Duplex; head: Buffer
}> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64')
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    const req = client.request({
      ...client.options, agent: false, path: options.wsPath,
      headers: {
        Host: new URL(client.origin).host,
        Origin: client.origin,
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    })
    req.on('upgrade', (res, socket, head) => {
      if (res.headers.upgrade?.toLowerCase() === 'websocket' && res.headers['sec-websocket-accept'] === accept) {
        resolve({ socket, head })
      } else {
        socket.destroy()
        reject(new Error('Invalid WebSocket upgrade'))
      }
    })
    req.on('response', (res) => {
      res.destroy()
      reject(new Error(`WebSocket upgrade failed with status ${res.statusCode}`))
    })
    req.on('timeout', () => req.destroy(new Error('WebSocket upgrade timed out')))
    req.on('error', reject)
    req.end()
  })
}

function webSocketPing({ socket, head }: Awaited<ReturnType<typeof openWebSocket>>) {
  let pending = head
  return () => new Promise<void>((resolve, reject) => {
    const nonce = randomBytes(8)
    const mask = randomBytes(4)
    const ping = Buffer.concat([Buffer.of(0x89, 0x80 | nonce.length), mask, nonce.map((byte, i) => byte ^ mask[i % 4]!)])
    const finish = (error?: Error) => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      if (error) reject(error)
      else resolve()
    }
    const onClose = () => finish(new Error('WebSocket closed before pong'))
    const onData = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 2) {
        const opcode = pending[0]! & 0x0f
        const size = pending[1]! & 0x7f
        const offset = size === 126 ? 4 : size === 127 ? 10 : 2
        if (pending.length < offset) return
        const length = offset === 4 ? pending.readUInt16BE(2)
          : offset === 10 ? Number(pending.readBigUInt64BE(2)) : size
        if (pending.length < offset + length) return
        const payload = pending.subarray(offset, offset + length)
        pending = pending.subarray(offset + length)
        if (opcode === 0x0a && payload.equals(nonce)) return finish()
        if (opcode === 0x08) return onClose()
      }
    }
    const timer = setTimeout(() => finish(new Error('WebSocket ping timed out')), TIMEOUT_MS)
    socket.on('data', onData)
    socket.once('close', onClose)
    socket.write(ping, (error) => { if (error) finish(error) })
  })
}

async function medianRoundTrip(roundTrip: () => Promise<void>): Promise<number> {
  const samples: number[] = []
  for (let sample = 0; sample < SAMPLES; sample++) {
    const start = performance.now()
    await roundTrip()
    samples.push(performance.now() - start)
  }
  return samples.sort((a, b) => a - b)[Math.floor(SAMPLES / 2)]!
}

async function capture(roundTrip: () => Promise<void>): Promise<number | Error> {
  try {
    return await medianRoundTrip(roundTrip)
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}

function protocolCheck(baseline: number | Error, delayed: number | Error, rttMs: number): ProtocolCheck {
  if (typeof baseline === 'number' && typeof delayed === 'number') return checkAddedRtt(baseline, delayed, rttMs)
  return {
    baselineMs: typeof baseline === 'number' ? baseline : null,
    delayedMs: typeof delayed === 'number' ? delayed : null,
    addedMs: null,
    passed: false,
    error: baseline instanceof Error ? baseline.message : (delayed as Error).message,
  }
}

export async function verifyProxyDelay(proxy: DelayProxy, rttMs: number, options: ProbeOptions) {
  const client = transport(options.baseUrl)
  let socket: Duplex | undefined
  const httpRoundTrip = () => healthRoundTrip(client)
  let ping: () => Promise<void>
  try {
    proxy.setRtt(0)
    // Use a persistent connection so the timed requests exclude the TLS handshake.
    const httpBaseline = await httpRoundTrip().then(() => capture(httpRoundTrip), (error: Error) => error)
    try {
      const upgraded = await openWebSocket(client, options)
      socket = upgraded.socket
      socket.on('error', () => socket?.destroy())
      ping = webSocketPing(upgraded)
    } catch (error) {
      ping = async () => { throw error }
    }
    const wsBaseline = await capture(ping)
    proxy.setRtt(rttMs)
    const http = protocolCheck(httpBaseline, await capture(httpRoundTrip), rttMs)
    const websocket = protocolCheck(wsBaseline, await capture(ping), rttMs)
    return {
      rttMs, toleranceMs: PROXY_RTT_TOLERANCE_MS, samplesPerProtocol: SAMPLES,
      bandwidth: 'unlimited', http, websocket, passed: http.passed && websocket.passed,
    } as const
  } finally {
    proxy.setRtt(0)
    socket?.destroy()
    client.agent.destroy()
  }
}

export type ProxyDelayCheck = Awaited<ReturnType<typeof verifyProxyDelay>>
