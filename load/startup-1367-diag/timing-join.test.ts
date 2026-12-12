import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RequestSample } from './replay.ts';
import { parseCaddyLog } from './timing-caddy.ts';
import { joinTiming, type TimingSet } from './timing-join.ts';
import { timingProxyRecord } from './timing-proxy.ts';

const id = 'abcdef00-0000-4000-8000-000000000001';
const second = 'abcdef00-0000-4000-8000-000000000002';
const app = { appMs: 10, poolWaitMs: 1, checkouts: 3, holdMs: 6 };
const request = (requestId: string, start = 100): RequestSample => ({
  endpoint: 'L', start, headers: start + 19, end: start + 24, bytes: 50,
  timing: { requestId, app, present: true },
});
const set = (requests: RequestSample[], overrides: Partial<TimingSet> = {}): TimingSet => ({
  arm: 'Aprime', route: 'root', drain: 'fast', target: 'caddy', mode: 'L', timing: 'on', round: 20,
  warmup: false, requests, ...overrides,
});
const capture = (requestId: string, headersMs = 17, upstreamHeadersMs = 14) => ({
  requestId, proxyMs: 22, upstreamMs: 20, upstreamHeadersMs, status: 200, outcome: 'response',
  startAt: 1_790_000_000_000, headersAt: 1_790_000_000_000 + headersMs,
});
const access = (requestId: string, duration = 18) => ({
  request_id: requestId, status: 200, size: 50, duration, upstream_latency_ms: '12', upstream_duration_ms: '15',
  server_timing: 'app;dur=10, pool;dur=1;desc="3", hold;dur=6',
});
const caddy = (...entries: ReturnType<typeof access>[]) => parseCaddyLog(entries.map((row) => JSON.stringify(row)).join('\n')).records;

test('joins parallel records by id across independent clocks and preserves signed differences', () => {
  const measurements = [capture(second, 21, 11), capture(id)].flatMap(timingProxyRecord);
  const log = caddy(access(second, 21), access(id));
  const rows = (offset: number) => joinTiming([set([
    request(id, offset), { ...request(second, offset + 1), endpoint: 'T' },
  ], { mode: 'parallel' })], measurements, log);
  assert.deepEqual(rows(1e12), rows(0));
  const [first, next] = rows(0);
  assert.equal(first.joined, 1);
  assert.equal(first.clientToProxyMs, 2);
  assert.equal(first.proxyToCaddyMs, 2);
  assert.equal(first.caddyToAppMs, 2);
  assert.equal(first.poolWaitMs, 1);
  assert.equal(first.holdMs, 6);
  assert.equal(first.appOtherMs, 3);
  assert.equal(first.appMs, first.poolWaitMs! + first.holdMs! + first.appOtherMs!);
  assert.equal(first.remainderMs, 3);
  assert.equal(next.joined, 1);
  assert.equal(next.clientToProxyMs, -2);
  assert.equal(next.proxyToCaddyMs, -1);
});

test('missing or inconsistent observations and duplicate ids fail closed', () => {
  const input = [set([request(id)])];
  const proxy = timingProxyRecord(capture(id));
  const log = caddy(access(id));
  assert.equal(joinTiming(input, proxy, [])[0].joined, 0);
  assert.equal(joinTiming(input, [], log)[0].joined, 0);
  assert.equal(joinTiming(input, proxy, caddy({ ...access(id), size: 51 }))[0].joined, 0);
  assert.equal(joinTiming(input, proxy, caddy({ ...access(id), server_timing: 'bad' }))[0].joined, 0);
  assert.equal(joinTiming(input, [...proxy, ...proxy], log)[0].joined, 0);
  assert.equal(joinTiming(input, proxy, caddy(access(id), { ...access(id), server_timing: 'bad' }))[0].joined, 0);
  assert.deepEqual(joinTiming([...input, set([request(id)], { warmup: true })], proxy, log)
    .map(({ joined }) => joined), [0, 0]);
});

test('direct requests require only app timing and the off comparison requires neither header', () => {
  const [direct] = joinTiming([set([request(id)], { target: 'direct' })], [], []);
  assert.equal(direct.joined, 1);
  assert.equal(direct.directToAppMs, 9);
  assert.equal(direct.remainderMs, undefined);
  const off = { target: 'direct', timing: 'off' } as const;
  assert.equal(joinTiming([set([request(id)], off)], [], [])[0].joined, 0);
  assert.equal(joinTiming([set([{ ...request(id), timing: { present: false, requestId: undefined, app: undefined } }],
    off)], [], [])[0].joined, 1);
});

test('serialized timing artifact contains only the explicit labels, id and numeric fields', () => {
  const polluted = {
    ...request(id), cookie: 'secret', body: 'secret', password: 'secret', upstreamUrl: 'secret', arbitraryNumeric: 123,
    timing: { ...request(id).timing!, app: { ...app, arbitraryHeader: 'secret' }, header: 'secret' },
  };
  const proxy = { ...capture(id), path: 'secret', headers: 'secret', body: 'secret', cookie: 'secret' };
  const [row] = joinTiming([set([polluted])], timingProxyRecord(proxy), caddy(access(id)));
  const json = JSON.stringify(row);
  assert.doesNotMatch(json, /secret|arbitraryNumeric/);
  assert.deepEqual(Object.keys(JSON.parse(json)).sort(), [
    'case', 'round', 'warmup', 'timing', 'requestId', 'bytes', 'clientTtfbMs', 'clientMs', 'joined',
    'appMs', 'poolWaitMs', 'checkouts', 'holdMs', 'appOtherMs', 'proxyMs', 'proxyUpstreamMs',
    'proxyHeadersMs', 'proxyUpstreamHeadersMs',
    'caddyMs', 'caddyUpstreamMs', 'caddyUpstreamLatencyMs', 'caddyStatus', 'caddyBytes',
    'clientToProxyMs', 'proxyToCaddyMs', 'caddyToAppMs', 'remainderMs',
  ].sort());
  for (const [key, value] of Object.entries(row)) {
    if (key !== 'case' && key !== 'requestId') assert.ok(Number.isFinite(value));
  }
});
