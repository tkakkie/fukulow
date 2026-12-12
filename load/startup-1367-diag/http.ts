import { on, once } from 'node:events';
import { request as http, type Agent, type IncomingMessage } from 'node:http';
import { connect, type ClientHttp2Session } from 'node:http2';
import { request as https } from 'node:https';
import type { Readable } from 'node:stream';
import { connect as tls } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './plan.ts';
import { readTimingHeaders } from './timing-headers.ts';

type ReadOptions = {
  signal: AbortSignal;
  cookie?: string;
  body?: object;
  paced?: boolean;
  capture?: boolean;
  timing?: boolean;
};

async function drain(stream: Readable, headers: number, options: ReadOptions) {
  let bytes = 0;
  const chunks: Buffer[] = [];
  if (options.paced) {
    // Read in bounded increments so a slow consumer can propagate backpressure.
    // Socket and HTTP/2 buffering still absorb some or all of a small response.
    for await (const _ of on(stream, 'readable', { close: ['end'], signal: options.signal })) {
      let chunk: Buffer | null;
      while ((chunk = stream.read(1024)) !== null) {
        bytes += chunk.length;
        const remaining = headers + bytes * 1000 / config.bytesPerSecond - performance.now();
        if (remaining > 0) await delay(remaining, undefined, { signal: options.signal });
      }
    }
  } else {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (options.capture) chunks.push(chunk);
    }
  }
  return { bytes, end: performance.now(), body: options.capture ? Buffer.concat(chunks).toString('utf8') : undefined };
}

const timeoutSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
export async function httpRead(base: URL, path: string, options: ReadOptions, agent?: Agent) {
  const signal = timeoutSignal(options.signal);
  const body = options.body ? JSON.stringify(options.body) : undefined;
  const send = base.protocol === 'https:' ? https : http;
  const start = performance.now();
  const req = send(new URL(path, base), {
    agent, signal, family: 4, rejectUnauthorized: false,
    method: body ? 'POST' : 'GET',
    headers: {
      'accept-encoding': 'identity',
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
    },
  });
  req.end(body);
  const response: IncomingMessage = (await once(req, 'response'))[0];
  req.on('error', (error) => response.destroy(error));
  const headers = performance.now();
  const payload = await drain(response, headers, { ...options, signal });
  if (!response.complete) throw new Error(`Incomplete response for ${path}`);
  return {
    ...payload, start, headers, status: response.statusCode, cookies: response.headers['set-cookie'] ?? [],
    timing: options.timing ? readTimingHeaders(response.headers) : undefined,
  };
}

export async function openProxySession(origin: URL, signal: AbortSignal) {
  const session = connect(origin, {
    createConnection: () => tls({
      host: '127.0.0.1', port: Number(origin.port), servername: 'localhost',
      ALPNProtocols: ['h2'], rejectUnauthorized: false,
    }),
  });
  try {
    await once(session, 'connect', { signal: timeoutSignal(signal) });
    // Request streams surface session failures, even if no navigation is active.
    session.on('error', () => session.destroy());
    return session;
  } catch (error) {
    session.destroy();
    throw error;
  }
}

export async function proxyRead(session: ClientHttp2Session, path: string, options: ReadOptions) {
  const signal = timeoutSignal(options.signal);
  const start = performance.now();
  const stream = session.request({ ':path': path, 'accept-encoding': 'identity', cookie: options.cookie }, { signal, endStream: true });
  try {
    const [response] = await once(stream, 'response', { signal });
    const headers = performance.now();
    const payload = await drain(stream, headers, { ...options, signal });
    return {
      ...payload, start, headers, status: response[':status'],
      timing: options.timing ? readTimingHeaders(response) : undefined,
    };
  } finally {
    stream.destroy();
  }
}
