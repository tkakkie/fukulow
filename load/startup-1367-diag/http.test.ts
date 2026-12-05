import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { config } from './plan.ts';
import { gitFile, proxyFiles } from './check.ts';
import { httpRead, openProxySession, proxyRead } from './http.ts';
import type { StartProxy } from './replay.ts';

test('loopback fixture drains the same complete body direct and through the pinned proxy', async (t) => {
  const bytes = 32_797;
  const server = createServer((req, res) => {
    res.writeHead(req.headers.cookie === 'fixture=only' ? 200 : 401, { 'content-length': bytes });
    res.end(Buffer.alloc(bytes));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = new URL(`http://localhost:${address.port}`);
  const directory = mkdtempSync(join(tmpdir(), 'fukulow-diag-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of proxyFiles) writeFileSync(join(directory, file), gitFile(`web/scripts/${file}`));
  const { startStartupProxy } = await import(join(directory, proxyFiles[0])) as { startStartupProxy: StartProxy };
  const proxy = await startStartupProxy(origin, { kind: 'none' });
  t.after(() => proxy.close());

  const options = { signal: AbortSignal.timeout(5000), cookie: 'fixture=only' };
  const h2 = await openProxySession(new URL(proxy.origin), options.signal);
  t.after(() => h2.destroy());
  const nav = proxy.beginNavigation();
  const [direct, proxied] = await Promise.all([
    httpRead(origin, '/direct', { ...options, paced: true }),
    proxyRead(h2, '/proxied', { ...options, paced: true }),
  ]);
  for (const result of [direct, proxied]) {
    assert.equal(result.status, 200);
    assert.equal(result.bytes, bytes);
    assert.ok(result.end - result.headers >= (1000 * bytes / config.bytesPerSecond) - 5);
  }
  const capture = nav.end();
  assert.deepEqual(capture.transportErrors, []);
  assert.equal(capture.heldRequests, 0);
  assert.equal(capture.proxyRequests.length, 1);
  assert.equal(capture.proxyRequests[0].outcome, 'response');
  assert.ok((capture.proxyRequests[0].upstreamMs ?? 0) > 0);
});
