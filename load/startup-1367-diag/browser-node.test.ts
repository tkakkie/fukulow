import assert from 'node:assert/strict';
import { Agent, IncomingMessage, type ClientRequest } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { decodeRead, nodeTransport } from './browser-node-http.ts';
import { replayReads } from './browser-node.ts';
import { initialReads } from './browser-reads.ts';

test('header, encoding, offset and Account predecessor factors change independently', () => {
  const frozen = initialReads('Aprime', 'channel').map((read, index) => ({
    ...read, offset: [0, 11, 14, 15][index], headers: { referer: '<origin>/', 'accept-encoding': 'gzip, br', accept: '*/*' },
  }));
  const origin = 'https://localhost:4242';
  const ref = replayReads('encoding', frozen, origin);
  assert.deepEqual(ref.map(read => read.offset), [0, 0, 0]);
  assert.equal(ref[0].headers.referer, origin + '/');
  assert.equal(ref[0].headers['accept-encoding'], 'gzip, br');
  assert.equal(replayReads('headers', frozen, origin)[0].headers['accept-encoding'], 'identity');
  assert.deepEqual(replayReads('proxy', frozen, origin)[0].headers, { 'accept-encoding': 'identity' });
  assert.match(ref[1].headers['x-fukulow-read-id'], /^diag-/);
  assert.deepEqual(replayReads('offsets', frozen, origin).map(read => read.offset), [0, 3, 4]);
  assert.deepEqual(replayReads('matched', frozen, origin).map(read => read.offset), [0, 11, 14, 15]);
});

test('decodes chained encodings for validation after drain', async () => {
  assert.deepEqual(await decodeRead(brotliCompressSync(gzipSync(Buffer.from('{"ok":true}'))), 'gzip, br'), { ok: true });
});

test('direct HTTP rejects an incomplete message even when draining yields parseable JSON', async () => {
  class IncompleteAgent extends Agent {
    addRequest(req: ClientRequest) {
      const reply = new IncomingMessage(new Socket());
      reply.httpVersion = '1.1';
      reply.statusCode = 200;
      queueMicrotask(() => {
        req.emit('response', reply);
        reply.push(Buffer.from('{"ok":true}'));
        reply.push(null);
      });
    }
  }
  const agent = new IncompleteAgent();
  const io = nodeTransport(new URL('http://127.0.0.1'), agent);
  try {
    await assert.rejects(io.read('/', {}, false, AbortSignal.timeout(1000)), { message: 'Incomplete HTTP response' });
  } finally {
    agent.destroy();
  }
});

test('paced transport drains the same bytes at the configured body rate', async t => {
  const { createServer, Agent } = await import('node:http');
  const { once } = await import('node:events');
  const { nodeTransport } = await import('./browser-node-http.ts');
  const bytes = Buffer.from(JSON.stringify({ pad: 'x'.repeat(10_000) }));
  const server = createServer((_req, res) => res.end(bytes));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const agent = new Agent({ keepAlive: true });
  t.after(async () => {
    agent.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const io = nodeTransport(new URL(`http://127.0.0.1:${address.port}`), agent);
  const signal = AbortSignal.timeout(1000);
  const fast = await io.read('/', {}, false, signal);
  const paced = await io.read('/', {}, true, signal);
  assert.deepEqual(fast.body, bytes);
  assert.deepEqual(paced.body, bytes);
  assert.equal(paced.bytes, bytes.length);
  assert.ok(paced.end - paced.headers >= 45);
});
