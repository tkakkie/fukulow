import assert from 'node:assert/strict';
import { test } from 'node:test';
import { c7Bound, contention, distribution, setTimes, transfer, union } from './aggregate.ts';
import { plan, shuffler } from './plan.ts';
import type { RequestSample } from './replay.ts';

const sample = (start: number, headers: number, end: number, bytes = 1000, upstreamMs?: number): RequestSample => ({
  start, headers, end, bytes, endpoint: 'T',
  proxy: upstreamMs === undefined ? undefined : {
    path: '/initial-timeline', method: 'GET', upgrade: false, startAt: start, headersAt: headers, endAt: end,
    bodyEndAt: end, proxyMs: end - start, upstreamMs, status: 200, outcome: 'response', error: null,
  },
});

test('interval union handles overlap, nesting, touching, gaps and empty input', () => {
  assert.equal(union([{ start: 5, end: 7 }, { start: 12, end: 14 }, { start: 0, end: 10 },
    { start: 14, end: 15 }, { start: 2, end: 11 }]), 14);
  assert.equal(union([]), 0);
});

test('set sums include overlap while unions deduct it', () => {
  assert.deepEqual(setTimes([sample(0, 4, 7, 1000, 6), sample(1, 6, 10, 500, 8)]), {
    sumMs: 16, unionMs: 10, headersSumMs: 9, headersUnionMs: 6, upstreamSumMs: 14,
  });
  assert.equal(setTimes([sample(0, 4, 7, 1000, 6), sample(10, 12, 13)]).upstreamSumMs, null);
  assert.equal(setTimes([sample(0, 4, 7), sample(10, 12, 13)]).unionMs, 10);
});

test('contention differences use per-request header time and preserve sign', () => {
  assert.equal(contention(sample(10, 18, 20), sample(100, 103, 104)), 5);
  assert.equal(contention(sample(10, 11, 20), sample(100, 103, 104)), -2);
});

test('transfer distinguishes paced header, body, total and upstream deltas', () => {
  assert.deepEqual(transfer(sample(100, 103, 124, 1000, 14), sample(10, 12, 19, 1100, 7)), {
    headersDeltaMs: 1, bodyDeltaMs: 14, endDeltaMs: 15, upstreamDeltaMs: 7, bytesDelta: -100,
  });
  assert.equal(transfer(sample(100, 103, 124), sample(10, 12, 19)).upstreamDeltaMs, null);
});

test('C7 bound retains both branches and p50 uses nearest rank', () => {
  assert.equal(c7Bound(10), 13);
  assert.equal(c7Bound(100), 100 * 1.10);
  assert.deepEqual(distribution([9, 4, 1, 2]), { n: 4, mean: 4, p50: 2, p95: 9 });
});

test('the seeded schedule repeats deterministically and paced sets have fast peers', () => {
  const a = shuffler(2816065573);
  const b = shuffler(2816065573);
  const fast = plan('fast');
  const first = a(fast);
  assert.deepEqual(first, b(fast));
  assert.notDeepEqual(first, a(fast));
  assert.equal(new Set(first).size, fast.length);
  for (const paced of plan('paced')) {
    assert.ok(fast.some((row) => JSON.stringify({ ...row, drain: 'paced' }) === JSON.stringify(paced)));
  }
});
