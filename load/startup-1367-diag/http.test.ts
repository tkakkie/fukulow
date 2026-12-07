import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { config, requestPath } from './plan.ts';
import { gitFile, proxyFiles } from './check.ts';
import { httpRead, openProxySession, proxyRead } from './http.ts';
import { replayer, type StartProxy } from './replay.ts';

async function loopback(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return new URL(`http://localhost:${address.port}`);
}

async function pinnedProxy(t: TestContext): Promise<StartProxy> {
  const directory = mkdtempSync(join(tmpdir(), 'fukulow-diag-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of proxyFiles) writeFileSync(join(directory, file), gitFile(`web/scripts/${file}`));
  const { startStartupProxy } = await import(join(directory, proxyFiles[0])) as { startStartupProxy: StartProxy };
  return startStartupProxy;
}

test('loopback fixture drains the same complete body direct and through the pinned proxy', async (t) => {
  const bytes = 32_797;
  const origin = await loopback(t, (req, res) => {
    res.writeHead(req.headers.cookie === 'fixture=only' ? 200 : 401, { 'content-length': bytes });
    res.end(Buffer.alloc(bytes));
  });
  const startStartupProxy = await pinnedProxy(t);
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

test('direct and replay reject a non-200 response or empty body', async (t) => {
  const origin = await loopback(t, (req, res) => {
    if (req.url === requestPath('root', 'me')) res.writeHead(503).end('unavailable');
    else res.writeHead(200).end();
  });
  const signal = AbortSignal.timeout(5000);
  const client = await replayer({ direct: origin, caddy: origin, cookie: 'fixture=only' },
    'A', await pinnedProxy(t), signal);
  t.after(() => client.close());
  await assert.rejects(client.direct('root', 'me'), { message: /Direct root me/, actual: 503 });
  await assert.rejects(client.direct('root', 'startup'), /Empty body for direct root startup/);
  const row = { arm: 'A', route: 'root', target: 'caddy', drain: 'fast' } as const;
  await assert.rejects(client.replay({ ...row, mode: 'me' }), { message: /caddy .*\/me/, actual: 503 });
  await assert.rejects(client.replay({ ...row, mode: 'startup' }), /Empty body for .*\/startup/);
});

test('truncated HTTP response fails during both fast and paced reads', async (t) => {
  const origin = await loopback(t, (_req, res) => {
    res.writeHead(200, { 'content-length': 128, connection: 'close' }).end('partial');
  });
  for (const paced of [false, true]) {
    await assert.rejects(httpRead(origin, '/truncated', { signal: AbortSignal.timeout(5000), paced }),
      /aborted|Incomplete response/i);
  }
});

test('parallel replay reports the request failure before the proxy capture failure', async (t) => {
  const failedPath = requestPath('root', 'startup');
  const origin = await loopback(t, (req, res) => {
    if (req.url === failedPath) res.writeHead(503).end('unavailable');
    else res.writeHead(200).end('ok');
  });
  const client = await replayer({ direct: origin, caddy: origin, cookie: 'fixture=only' },
    'A', await pinnedProxy(t), AbortSignal.timeout(5000));
  t.after(() => client.close());
  const row = { arm: 'A', route: 'root', target: 'caddy', drain: 'fast' } as const;
  await assert.rejects(client.replay({ ...row, mode: 'parallel' }), (error) => {
    assert.ok(error instanceof AggregateError);
    const [requestError, captureError] = error.errors;
    assert.ok(requestError instanceof assert.AssertionError);
    assert.equal(requestError.actual, 503);
    assert.ok(captureError instanceof assert.AssertionError);
    assert.equal(captureError.actual, 2);
    assert.equal(captureError.expected, 1);
    assert.equal(String(error), `AggregateError: ${String(requestError)} | Proxy capture: ${String(captureError)}`);
    assert.match(String(error), /caddy .*\/startup.*\| Proxy capture:/s);
    return true;
  });
  assert.equal((await client.replay({ ...row, mode: 'me' })).length, 1);
});
