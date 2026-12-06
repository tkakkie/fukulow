import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import { judgeLatency } from './latency.ts';

const block = (ms: number) => Array<number>(config.replay.timedRequestsPerBlock).fill(ms);
const repeated = (ms: number) => Array.from({ length: 4 }, () => block(ms));

test('nearest rank uses all raw samples, including duplicates', () => {
  const baseline = [
    [...block(100).slice(0, 800), ...block(110).slice(800)],
    block(100), block(100), block(102),
  ];
  const result = judgeLatency(baseline, repeated(100));
  assert.equal(result.status, 'PASS');
  assert.deepEqual(result.arms?.B.blockP95, [110, 100, 100, 102]);
  assert.equal(result.arms?.B.p50, 100);
  assert.equal(result.arms?.B.p95, 110);
  assert.equal(result.arms?.B.spread, 10 / 102);
});

test('10% is allowed and exceeding it in either arm invalidates the cell', () => {
  assert.equal(judgeLatency([block(90), block(100), block(100), block(100)], repeated(100)).status, 'PASS');
  const bad = [block(89), block(100), block(100), block(100)];
  assert.equal(judgeLatency(bad, repeated(100)).status, 'INVALID');
  assert.equal(judgeLatency(repeated(100), bad).status, 'INVALID');
});

test('rejects missing blocks, missing samples and nonfinite latencies', () => {
  const full = repeated(100);
  assert.equal(judgeLatency(full.slice(1), full).status, 'INVALID');
  assert.equal(judgeLatency(full, [...full.slice(1), block(100).slice(1)]).status, 'INVALID');
  assert.equal(judgeLatency(full, [...full.slice(1), block(NaN)]).status, 'INVALID');
});
