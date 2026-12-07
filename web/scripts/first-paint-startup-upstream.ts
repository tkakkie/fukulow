import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http'
import type { Http2ServerRequest, OutgoingHttpHeaders } from 'node:http2'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import type { Socket } from 'node:net'

// Hop headers and HTTP/2 pseudo-headers belong to one connection. End-to-end
// values stay intact, including separate Set-Cookie fields.
const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer'])

export function responseHeaders(reply: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {}
  for (let i = 0; i < reply.rawHeaders.length; i += 2) {
    const name = reply.rawHeaders[i].toLowerCase()
    if (hopHeaders.has(name)) continue
    const value = reply.rawHeaders[i + 1]
    const previous = headers[name]
    headers[name] = previous === undefined ? value : [previous, value].flat().map(String)
  }
  return headers
}

export function startupUpstream(upstream: URL) {
  const tls = upstream.protocol === 'https:'
  const agent = tls ? new HttpsAgent({ keepAlive: true, rejectUnauthorized: false }) : new HttpAgent({ keepAlive: true })
  return {
    request(req: IncomingMessage | Http2ServerRequest) {
      const headers: string[] = []
      const h2 = req.httpVersionMajor === 2
      let hasHost = false
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]
        if (h2 && (name.startsWith(':') || hopHeaders.has(name.toLowerCase()))) continue
        if (name.toLowerCase() === 'host') hasHost = true
        headers.push(name, req.rawHeaders[i + 1])
      }
      if (h2 && !hasHost) headers.push('Host', String(req.headers[':authority']))
      return (tls ? httpsRequest : httpRequest)({
        hostname: upstream.hostname === 'localhost' ? '127.0.0.1' : upstream.hostname,
        port: upstream.port, servername: upstream.hostname, agent,
        path: req.url, method: req.method, headers,
      })
    },
    idleSockets: () => Object.values(agent.freeSockets).reduce((sum, sockets) => sum + (sockets?.length ?? 0), 0),
    close: () => agent.destroy(),
  }
}

export function writeUpgradeHead(socket: Socket, response: IncomingMessage, upgraded: boolean) {
  let head = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\n`
  for (let i = 0; i < response.rawHeaders.length; i += 2) {
    const name = response.rawHeaders[i]
    // Node has already decoded chunk framing on a rejected upgrade.
    if (!upgraded && /^(connection|transfer-encoding)$/i.test(name)) continue
    head += `${name}: ${response.rawHeaders[i + 1]}\r\n`
  }
  if (!upgraded) head += 'Connection: close\r\n'
  socket.write(head + '\r\n')
}
