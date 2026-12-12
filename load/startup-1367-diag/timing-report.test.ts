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
    row('L', 10, { appMs: 8, poolWaitMs: 2, holdMs: 3, appOtherMs: 3 }),
    row('L', 12, { round: 21, joined: 0 }), row('L', 99, { warmup: 1, joined: 0 }),
    row('L', 99, { timing: 0, joined: 0 }),
    row('L', 14, { case: 'root/direct/parallel/L', appMs: 12, poolWaitMs: 6, holdMs: 3, appOtherMs: 3 }),
    row('L', 77, { case: 'root/direct/parallel/L', round: 22 }),
  ]);
  assert.equal(result.expected, 1400);
  assert.equal(result.observed, 4);
  assert.equal(result.unjoined, 1);
  const phases = result.parallelDeltas.find((entry) => entry.case === 'root/direct/L')?.metrics;
  assert.deepEqual(phases?.clientTtfbMs, { n: 1, mean: 4, p50: 4, p90: 4 });
  assert.equal(phases?.appMs?.mean, 4);
  assert.equal(phases?.poolWaitMs?.mean, 4);
  assert.equal(phases?.appOtherMs?.mean, 0);
  assert.match(timingMarkdown(result), /\| App \| Pool wait \| Hold \| App other \|/);
  assert.match(timingMarkdown(result), /Unjoined: 1\. Missing: 1396/);
});

test('Caddy overhead compares isolated and parallel requests in the same case and round', () => {
  const caddy = (mode: string, endpoint: string, ms: number, overrides: Partial<TimingRow> = {}) =>
    row(endpoint, ms, { case: `channel/caddy/${mode}/${endpoint}`, ...overrides });
  const result = timingReport([
    caddy('isolated', 'startup', 12), caddy('isolated', 'startup', 10, { timing: 0 }),
    caddy('isolated', 'L', 7), caddy('isolated', 'L', 4, { timing: 0 }),
    caddy('isolated', 'T', 9), caddy('isolated', 'T', 8, { timing: 0 }),
    caddy('parallel', 'L', 12), caddy('parallel', 'L', 8, { timing: 0 }),
    caddy('parallel', 'T', 10), caddy('parallel', 'T', 11, { timing: 0 }),
    caddy('parallel', 'L', 9, { round: 21 }), caddy('parallel', 'T', 12, { round: 21 }),
    caddy('parallel', 'L', 7, { round: 21, timing: 0 }), caddy('parallel', 'T', 10, { round: 22, timing: 0 }),
  ]);
  assert.equal(result.expected, 1400);
  assert.equal(result.observed, 7);
  assert.equal(result.unjoined, 0);
  const overhead = (name: string) => result.overhead.find((entry) => entry.case === `channel/caddy/${name}`);
  assert.equal(overhead('isolated/startup')?.metrics[0].delta?.mean, 2);
  assert.equal(overhead('isolated/L+T')?.metrics[0].delta?.mean, 4);
  assert.equal(overhead('parallel/L')?.n, 2);
  assert.equal(overhead('parallel/T')?.metrics[0].delta?.mean, -1);
  assert.equal(overhead('parallel/L+T')?.n, 1);
  assert.equal(overhead('parallel/L+T')?.metrics[0].delta?.mean, 1);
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
