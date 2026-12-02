// Delay TCP bytes without parsing TLS, HTTP or WebSocket traffic.
import { once } from 'node:events'
import { createConnection, createServer, type Socket } from 'node:net'

function forward(source: Socket, target: Socket, delayMs: () => number): () => void {
  const queue: Array<{ due: number; bytes: Buffer | null }> = []
  let queuedBytes = 0
  let timer: NodeJS.Timeout | undefined

  const flush = () => {
    if (timer !== undefined || target.writableNeedDrain) return
    while (queue.length > 0) {
      const next = queue[0]!
      const remaining = next.due - performance.now()
      if (remaining > 0) {
        timer = setTimeout(() => {
          timer = undefined
          flush()
        }, Math.ceil(remaining))
        if (queuedBytes < 1024 * 1024) source.resume()
        return
      }
      queue.shift()
      if (next.bytes === null) {
        target.end()
        return
      }
      queuedBytes -= next.bytes.length
      if (!target.write(next.bytes)) {
        source.pause()
        return
      }
    }
    source.resume()
  }

  const enqueue = (bytes: Buffer | null) => {
    queue.push({ due: performance.now() + delayMs(), bytes })
    queuedBytes += bytes?.length ?? 0
    // Bound pending data without serializing the propagation delay of successive chunks.
    if (queuedBytes >= 1024 * 1024) source.pause()
    flush()
  }
  source.on('data', enqueue)
  source.once('end', () => enqueue(null))
  target.on('drain', flush)
  return () => {
    clearTimeout(timer)
    queue.length = 0
  }
}

export async function startDelayProxy(upstreamPort: number) {
  let rttMs = 0
  const connections = new Set<() => void>()
  const server = createServer({ allowHalfOpen: true, noDelay: true }, (client) => {
    const upstream = createConnection({
      host: '127.0.0.1', port: upstreamPort, allowHalfOpen: true, noDelay: true,
    })
    const toServer = forward(client, upstream, () => rttMs / 2)
    const toClient = forward(upstream, client, () => rttMs / 2)
    const close = () => {
      toServer()
      toClient()
      client.destroy()
      upstream.destroy()
    }
    let closedSockets = 0
    const forgetWhenClosed = () => {
      if (++closedSockets === 2) connections.delete(close)
    }
    connections.add(close)
    client.once('error', close)
    upstream.once('error', close)
    client.once('close', forgetWhenClosed)
    upstream.once('close', forgetWhenClosed)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing delay proxy address')
  return {
    port: address.port,
    setRtt(ms: number) {
      if (!Number.isFinite(ms) || ms < 0) throw new Error('Invalid proxy RTT')
      rttMs = ms
    },
    async close() {
      for (const close of connections) close()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
      })
    },
  }
}

export type DelayProxy = Awaited<ReturnType<typeof startDelayProxy>>
