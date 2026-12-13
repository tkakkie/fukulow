import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { channel, config, requestPath } from './plan.ts';
import { gitFile, proxyFiles } from './check.ts';
import { httpRead, openProxySession, proxyRead } from './http.ts';
import { replayer, type StartProxy } from './replay.ts';
import { annotateTimingProxy, type TimingProxyRecord } from './timing-proxy.ts';

async function loopback(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return new URL(`http://localhost:${address.port}`);
}

async function pinnedProxy(t: TestContext, timing = false): Promise<StartProxy> {
  const directory = mkdtempSync(join(tmpdir(), 'fukulow-diag-unit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of proxyFiles) {
    const source = gitFile(`web/scripts/${file}`);
    writeFileSync(join(directory, file), timing && file === proxyFiles[0] ? annotateTimingProxy(source.toString()) : source);
  }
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

test('timing replay collects the app id independently on each side of the pinned proxy', async (t) => {
  const paths: string[] = [];
  const ids = ['abcdef00-0000-4000-8000-000000000001', 'abcdef00-0000-4000-8000-000000000002'];
  const origin = await loopback(t, (req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(200, {
      'x-fukulow-request-id': req.url === requestPath('root', 'L') ? ids[0] : ids[1],
      'server-timing': 'app;dur=12.000, pool;dur=3.000;desc="2", hold;dur=7.000',
      'set-cookie': 'unrelated=secret',
    }).end('test payload');
  });
  const client = await replayer({ direct: origin, caddy: origin, cookie: 'fixture=only' },
    'A', await pinnedProxy(t, true), AbortSignal.timeout(5000));
  t.after(() => client.close());
  const captured: TimingProxyRecord[] = [];
  const requests = await client.replay({
    arm: 'Aprime', route: 'root', target: 'caddy', drain: 'fast', mode: 'parallel', timing: 'on',
  }, (rows) => captured.push(...rows));
  assert.deepEqual(paths.sort(), [requestPath('root', 'L'), requestPath('root', 'T')].sort());
  assert.deepEqual(requests.map((row) => row.timing?.requestId), ids);
  assert.deepEqual(captured.map(({ requestId }) => requestId).sort(), ids);
  assert.ok(captured.every((row) => row.timing && row.timing.upstreamMs > 0));
  assert.equal(requests[0].timing?.app?.appMs, 12);
  assert.doesNotMatch(JSON.stringify([requests, captured]), /unrelated|secret|fixture|payload/);
});

test('timing-on preflight requires the Caddy access-log row to parse and join', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'fukulow-diag-preflight-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logPath = join(directory, 'caddy-timing.jsonl');
  const id = 'abcdef00-0000-4000-8000-000000000001';
  const timing = 'app;dur=12, pool;dur=3;desc="2", hold;dur=7';
  const headers = { 'x-fukulow-request-id': id, 'server-timing': timing };
  const direct = await loopback(t, (req, res) => {
    res.writeHead(200, headers).end(JSON.stringify({
      channel_list: { channels: Array(50).fill({}) },
      timeline: req.url?.endsWith('?timeline=false') ? null : { channel_id: channel, page: {}, authors: [] },
    }));
  });
  const body = 'startup payload';
  const access = { request_id: id, server_timing: timing, status: 200, size: Buffer.byteLength(body),
    duration: 20, upstream_latency_ms: '15.5', upstream_duration_ms: '18' };
  let log: object = access;
  const paths: string[] = [];
  const caddy = await loopback(t, (req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(200, headers).end(body);
    writeFileSync(logPath, JSON.stringify(log) + '\n');
  });
  const client = await replayer({ direct, caddy, cookie: 'fixture=only' },
    'A', await pinnedProxy(t, true), AbortSignal.timeout(5000));
  t.after(() => client.close());
  const preflight = () => client.preflight({ timing: 'on', logPath });
  await preflight();
  log = { ...access, size: 0 };
  await assert.rejects(preflight(), /Caddy preflight request did not join/);
  log = { ...access, resp_headers: {} };
  await assert.rejects(preflight(), /Invalid Caddy preflight access-log schema/);
  assert.deepEqual(paths, Array(3).fill(requestPath('root', 'startup')));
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
