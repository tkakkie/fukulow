import { on, once } from 'node:events';
import { request, type Agent, type IncomingHttpHeaders } from 'node:http';
import type { ClientHttp2Session, IncomingHttpHeaders as H2Headers } from 'node:http2';
import type { Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliDecompress, gunzip, inflate, zstdDecompress } from 'node:zlib';
import { promisify } from 'node:util';
import { diagnosticHeaders } from '../../web/scripts/first-paint-startup-diag-redact.ts';
import { config } from './plan.ts';

const decompress = { gzip: promisify(gunzip), br: promisify(brotliDecompress),
  deflate: promisify(inflate), zstd: promisify(zstdDecompress) } as const;

export async function decodeRead(bytes: Buffer, encoding: string | null): Promise<unknown> {
  let body = bytes;
  for (const value of (encoding ?? 'identity').split(',').map(part => part.trim()).reverse()) {
    if (value === 'identity') continue;
    if (!Object.hasOwn(decompress, value)) throw new Error('Unsupported response encoding');
    body = await decompress[value as keyof typeof decompress](body);
  }
  return JSON.parse(body.toString('utf8'));
}

async function drain(stream: Readable, response: IncomingHttpHeaders | H2Headers, status: number | null,
  start: number, paced: boolean, signal: AbortSignal) {
  const headers = performance.now();
  let bytes = 0;
  const chunks: Buffer[] = [];
  if (paced) {
    for await (const _ of on(stream, 'readable', { close: ['end'], signal })) {
      let chunk: Buffer | null;
      while ((chunk = stream.read(1024)) !== null) {
        chunks.push(chunk);
        bytes += chunk.length;
        const wait = headers + bytes * 1000 / config.bytesPerSecond - performance.now();
        if (wait > 0) await delay(wait, undefined, { signal });
      }
    }
  } else {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      bytes += chunk.length;
    }
  }
  const end = performance.now();
  const fields = diagnosticHeaders(response);
  return { start, headers, end, status, bytes, fields, encoding: fields['content-encoding'] ?? null,
    body: Buffer.concat(chunks) };
}

export function nodeTransport(base: URL, agent: Agent) {
  let nextId = 0;
  const ids = new WeakMap<Socket, number>();
  return {
    async read(path: string, fields: Record<string, string>, paced: boolean, signal: AbortSignal, session?: ClientHttp2Session) {
      if (session) {
        const start = performance.now();
        const stream = session.request({ ':path': path, ...fields }, { signal, endStream: true });
        try {
          const [response] = await once(stream, 'response', { signal }) as [H2Headers];
          return { ...await drain(stream, response, typeof response[':status'] === 'number' ? response[':status'] : null, start, paced, signal),
            protocol: session.alpnProtocol === 'h2' ? 'h2' : null, socket: null };
        } finally {
          stream.destroy();
        }
      }
      const start = performance.now();
      const req = request(new URL(path, base), { agent, signal, headers: fields, family: 4 });
      req.end();
      const socketTrace = { socketId: null as number | null, assigned: null as number | null, tcp: null as number | null,
        reused: null as boolean | null };
      req.once('socket', (socket: Socket) => {
        if (!ids.has(socket)) ids.set(socket, ++nextId);
        socketTrace.socketId = ids.get(socket) ?? null;
        socketTrace.assigned = performance.now();
        socketTrace.reused = req.reusedSocket;
        if (socket.connecting) socket.once('connect', () => { socketTrace.tcp = performance.now(); });
      });
      const [reply] = await once(req, 'response', { signal });
      req.on('error', error => reply.destroy(error));
      const result = await drain(reply, reply.headers, reply.statusCode ?? null, start, paced, signal);
      if (!reply.complete) throw new Error('Incomplete HTTP response');
      return { ...result, protocol: reply.httpVersion === '1.1' ? 'http/1.1' : null, socket: socketTrace };
    },
  };
}
