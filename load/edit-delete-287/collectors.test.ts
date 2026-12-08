import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFields } from '../pool-before-after-diagnostic-logs.ts';
import { enclosingCuts, histogramDelta, poolCuts, poolResources } from './pool.ts';
import { checkedTicks, collectTicks, counter, cpuIntervals, type Tick } from './process-series.ts';
import { cpuChange } from './impact.ts';
import { searchOutcome } from './database-io.ts';
import { throughput, transactionTimes } from './diagnostics.ts';
import { openLoop, type RequestSample } from './traffic.ts';

test('early wakeups are retried before starting a request or taking a resource sample', async t => {
  const signal = new AbortController().signal;
  let times = [1000, 1001.5, 1001.9, 1002, 1003];
  t.mock.method(performance, 'now', () => times.shift() ?? 1003);
  const requests: RequestSample[] = [];
  await openLoop([{operation: 'send', atMs: 2, member: 0, measured: true}], {send: 1}, signal,
    async () => ({status: 201, error: null}), sample => requests.push(sample), 1000);
  assert.equal(requests[0].startedMs, 2);

  times = [1000, 1001.5, 1001.9, 1002, 1003];
  const ticks = await collectTicks(1002, 100, () => 1002, signal, async () => [42]);
  assert.deepEqual(checkedTicks(ticks, 1002, 100, 1, 1), [[42]]);
});

test('parses cgroup bytes, CPU usec and process kB and rejects corrupt fields', () => {
  assert.equal(counter('file 172\nanon 255211\n', 'anon'), 255211);
  assert.equal(counter('usage_usec 1700\nsystem_usec 100', 'usage_usec'), 1700);
  assert.equal(counter('VmRSS:\t 110 kB', 'VmRSS:', 'kB'), 110);
  for (const text of ['VmRSS: -1 kB', 'VmRSS: 2 KiB', 'VmRSS: NaN kB', 'VmSize: 10 kB']) {
    assert.throws(() => counter(text, 'VmRSS:', 'kB'));
  }
});

test('short, missing, duplicated or late collector series cannot yield a resource value', () => {
  for (const every of [100, 1000]) {
    const first: Tick = {scheduled: 1000, started: 1001, finished: 1010, values: [2]};
    const next: Tick = {scheduled: 1000 + every, started: 1001 + every, finished: 1010 + every, values: [4]};
    assert.deepEqual(checkedTicks([first, next], 1000, every, 2, 1), [[2], [4]]);
    for (const bad of [[], [first], [first, first], [first, {...next, values: null}],
      [first, {...next, finished: next.scheduled + every}]]) {
      assert.equal(checkedTicks(bad, 1000, every, 2, 1), undefined);
    }
  }
  assert.deepEqual(cpuIntervals([[10], [2_000_010], [5_000_010]], [0, 1000, 2500], 0), [2, 2]);
  assert.deepEqual(cpuChange([4, 6], [5, 7]), {baselineCores: 5, mixedCores: 6, deltaCores: 1, deltaPercent: 100 * (1.2 - 1)});
});

test('uses complete cuts of each pool and retains cumulative wait thresholds', () => {
  const pools = ['general', 'send_preflight', 'send_admitted'];
  const log = pools.flatMap((pool, p) => Array.from({length: 4}, (_, i) => {
    const at = 1000 + i * 1000 + p * 10;
    return `2026-12-09T00:00:00Z ${JSON.stringify({target: 'fukulow', fields: {event: 'pool_stats', version: 3,
      pool, interval_ms: 1000, sample_sequence: i + 1, sample_elapsed_ms: 1000, sample_started_unix_ms: at,
      in_use: p + 1, checkout_in_use_peak: p + 2,
      peak_counts_valid: true, acquire_timeout: 0, ...Object.fromEntries(waitFields.map((key, edge) => [key, i * (edge + 1)])),
    }})}`;
  })).join('\n');
  const rows = poolCuts(log);
  const cuts = enclosingCuts(rows, 1500, 3500);
  assert.deepEqual(cuts.map(pool => [pool[0].at, pool.at(-1)?.at]), [[1000, 4000], [1010, 4010], [1020, 4020]]);
  assert.deepEqual(histogramDelta(cuts), waitFields.map((_, i) => 9 * (i + 1)));
  assert.deepEqual(poolResources(rows, 1500, 2), {active: [6, 6], activePeak: 9, poolTimeouts: 0});
  assert.equal(histogramDelta(enclosingCuts(rows.filter(row => row.sequence !== 2), 1500, 3500)), undefined);
  assert.deepEqual(poolResources(rows.slice(0, -1), 1500, 2), {});
});

test('pool occupancy tolerates jitter but requires a full contiguous sequence from every pool', () => {
  const rows = ['general', 'send_preflight', 'send_admitted'].flatMap(pool =>
    [-2, 998, 2002, 2998, 4000].map((at, i, times) => ({
      pool, at: 1000 + at, sequence: i + 1, elapsedMs: i ? at - times[i - 1] : 1000,
      active: i, peak: i, timeouts: 0, wait: waitFields.map(() => 0),
    })));
  assert.deepEqual(poolResources(rows, 1000, 3).active, [3, 6, 9]);
  const missed = rows.filter(row => row.pool !== 'general' || row.sequence !== 3);
  assert.deepEqual(poolResources(missed, 1000, 3), {});
  // Tokio can skip a cut without a sequence gap. Retain enough rows to isolate that failure.
  const skip = rows.map(row => row.pool === 'general' && row.sequence === 3 ?
    {...row, at: row.at + 750, elapsedMs: row.elapsedMs + 750} : row);
  assert.deepEqual(poolResources(skip, 1000, 3), {});
  const short = rows.map(row => row.sequence === 4 ? {...row, at: 4000} : row);
  assert.deepEqual(poolResources(short, 1000, 3), {});
});

test('attributes diagnostic time to write transactions, excluding reads and rollbacks', () => {
  const line = (seconds: string, backend: string, sql: string, duration = 0.25) =>
    `2026-12-09T00:00:00.${seconds}Z 2026-12-09 00:00:00.${seconds} UTC [${backend}] fukulow_app fukulow | LOG:  duration: ${duration} ms  ${sql}`;
  const logs = [
    line('004', 'aa.1', 'statement: BEGIN'), line('005', 'bb.2', 'statement: BEGIN'),
    line('008', 'aa.1', 'execute sqlx_s_1: INSERT INTO channel_log (organization_id) VALUES ($1)'),
    line('010', 'bb.2', 'statement: COMMIT'), line('012', 'cc.3', 'statement: BEGIN'),
    line('018', 'cc.3', 'execute sqlx_s_1: INSERT INTO channel_log (organization_id) VALUES ($1)'),
    line('019', 'cc.3', 'statement: ROLLBACK'), line('020', 'aa.1', 'statement: COMMIT'),
  ].join('\n');
  assert.deepEqual(transactionTimes(logs, 'delete').times.map(row => row.ms), [16.25]);
  assert.equal(transactionTimes(logs, 'edit').operation, 'edit');
  assert.equal(searchOutcome({exit: 1, stdout: 'Organization status=mismatch messages_scanned=1'}), false);
  assert.equal(searchOutcome({exit: 2, stdout: 'Organization status=incomplete messages_scanned=1'}), undefined);
  assert.equal(searchOutcome({exit: 0, stdout: 'Organization status=consistent messages_scanned=1'}), true);
  assert.deepEqual(throughput([3, 2, 1], 3, 500, 1, {peak: 4}), {totalMs: 500, completed: 3, operationsPerSecond: 6,
    refusals: 1, p50Ms: 2, p95Ms: 3, p99Ms: 3, writer: {peak: 4}});
});
