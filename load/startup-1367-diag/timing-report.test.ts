import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TimingRow } from './timing-join.ts';
import { timingMarkdown, timingReport } from './timing-report.ts';

const row = (endpoint: string, ms: number, overrides: Partial<TimingRow> = {}): TimingRow => ({
  case: `root/direct/isolated/${endpoint}`, round: 20, warmup: 0, timing: 1, bytes: 50,
  clientTtfbMs: ms, clientMs: ms + 1, joined: 1, ...overrides,
});

test('scored coverage counts missing joins and excludes warmups and overhead failures', () => {
  const result = timingReport([
    row('L', 10), row('L', 12, { round: 21, joined: 0 }), row('L', 99, { warmup: 1, joined: 0 }),
    row('L', 99, { timing: 0, joined: 0 }),
    row('L', 14, { case: 'root/direct/parallel/L' }), row('L', 77, { case: 'root/direct/parallel/L', round: 22 }),
  ]);
  assert.equal(result.expected, 1400);
  assert.equal(result.observed, 4);
  assert.equal(result.unjoined, 1);
  assert.deepEqual(result.parallelDeltas.find((entry) => entry.case === 'root/direct/L')?.metrics.clientTtfbMs,
    { n: 1, mean: 4, p50: 4, p90: 4 });
  assert.match(timingMarkdown(result), /Unjoined: 1\. Missing: 1396/);
});

test('overhead pairs the same round, sums isolated L and T, and reports p90 and the mean', () => {
  const result = timingReport([
    row('L', 9), row('T', 12), row('L', 8, { timing: 0 }), row('T', 11, { timing: 0 }),
    row('L', 15, { round: 21 }), row('T', 6, { round: 21 }),
    row('L', 12, { timing: 0, round: 21 }), row('T', 3, { timing: 0, round: 21 }),
    row('L', 55, { round: 22 }), row('T', 88, { round: 22 }),
  ]);
  const pair = result.overhead.find((entry) => entry.case === 'root/direct/isolated/L+T');
  assert.equal(pair?.n, 2);
  assert.deepEqual(pair?.metrics.find((metric) => metric.metric === 'clientTtfbMs')?.delta,
    { n: 2, mean: 4, p50: 2, p90: 6 });
});
