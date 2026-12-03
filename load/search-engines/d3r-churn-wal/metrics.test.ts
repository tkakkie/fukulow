import assert from 'node:assert/strict';
import { test } from 'node:test';
import { derive, firstTouch, phaseMetrics, throughput } from './metrics.ts';
import type { Operation } from './pacing.ts';
import type { Phase } from './phase.ts';
import type { Sample } from './sampling.ts';

const table = {n_tup_ins: 0, n_tup_upd: 0, n_tup_del: 0, n_tup_hot_upd: 0, n_dead_tup: 0,
  autovacuum_count: 0, last_autovacuum: null, total_autovacuum_time: 0};
const sample = (boundary: Sample['boundary'], elapsedMs: number, bytes: number, fpi: number): Sample =>
  ({boundary, elapsedMs, walLsnBytes: bytes, at: new Date(elapsedMs).toISOString(), lsn: '0/0',
    blockSize: 8192, dbStatsReset: null, io: null, vacuum: [],
    wal: {wal_bytes: bytes, wal_fpi: fpi, wal_records: fpi * 3, wal_buffers_full: 0, stats_reset: 'T'},
    checkpointer: {num_timed: 0, num_requested: 3, num_done: 3, buffers_written: 100, stats_reset: 'T'},
    checkpointerWait: 'CheckpointerMain', redoLsn: '0/0', tables: {messages: {...table}, message_search_terms: {...table}}});

const op = (index: number, startedMs: number, latencyMs: number, kind: Operation['kind'] = 'Edit'): Operation =>
  ({index, kind, startedMs, latencyMs, completedMs: startedMs + latencyMs,
    lagMs: startedMs - index * 20, termRowsDeleted: 25, termRowsInserted: kind === 'Edit' ? 30 : 0,
    termRowsUnchanged: kind === 'Edit' ? 12 : 0});

function phase(id: Phase['id'], bytes: number, fpi: number): Phase {
  const kinds: Operation['kind'][] = id === 'D1' ? ['Delete', 'Delete', 'Delete']
    : id.startsWith('M') ? ['Edit', 'Delete', 'Edit'] : ['Edit', 'Edit', 'Edit'];
  return {id, planned: 3, plannedEdits: kinds.filter(k => k === 'Edit').length, planMs: 60, completed: true, targets: [],
    operations: kinds.map((kind, i) => op(i, i * 20, 2 + i, kind)), samples: [sample('before', 0, 0, 0), sample('after', 60, bytes, fpi)]};
}

test('phase and derived attribution use the recorded WAL, latency, and operation counts', () => {
  const e1 = phase('E1', 120_000, 10);
  assert.deepEqual(derive([e1, phase('E2', 60_000, 4), phase('D1', 30_000, 3), phase('M1', 105_000, 6)]), {
    editWalBytesPerOp: 40_000, deleteWalBytesPerOp: 10_000, firstTouchFpiShare: {value: .6},
    mix: {predictedWalBytesPerOp: 30_000, measuredWalBytesPerOp: 35_000, measuredMinusPredicted: 5000},
  });
  const m = phaseMetrics(e1);
  assert.ok(m);
  assert.equal(m.fpiBytesShareUpperBound, 8192 * 10 / 120_000);
  assert.deepEqual(m.latencyMs, {p50: 3, p95: 4, p99: 4, max: 4});
  assert.deepEqual([m.termRowsDeletedPerOp, m.termRowsInsertedPerOp, m.termRowsUnchangedPerOp], [25, 30, 12]);
  assert.equal(phaseMetrics(phase('M1', 105_000, 6))?.termRowsUnchangedPerOp, 8);
  assert.equal(phaseMetrics(phase('D1', 30_000, 3))?.termRowsUnchangedPerOp, 0);
});

test('first touch is unavailable for interruptions, new checkpoints, counter resets and incomplete pairs', () => {
  const e1 = phase('E1', 800, 10);
  const e2 = phase('E2', 400, 4);
  assert.match(firstTouch(e1).reason ?? '', /did not finish/);
  e2.samples[0].checkpointer.num_requested++;
  assert.match(firstTouch(e1, e2).reason ?? '', /checkpoint activity/);
  e2.samples[0].checkpointer.num_requested--;
  e2.samples[1].checkpointerWait = 'CheckpointWriteDelay';
  assert.match(firstTouch(e1, e2).reason ?? '', /checkpoint activity/);
  e2.samples[1].checkpointerWait = 'CheckpointerMain';
  e2.samples[1].wal.stats_reset = 'later';
  assert.match(firstTouch(e1, e2).reason ?? '', /WAL counters/);
  e2.samples[1].wal.stats_reset = 'T';
  e1.samples[1].wal.wal_fpi = 0;
  assert.match(firstTouch(e1, e2).reason ?? '', /E1 FPI is zero/);
  e2.operations.pop();
  assert.match(firstTouch(e1, e2).reason ?? '', /paired target/);
});

test('the M2 split preserves the fixed plan and recognizes a VACUUM tail', () => {
  const mix = phase('M2', 3000, 2);
  mix.operations = [op(0, 1, 25), op(1, 45, 30, 'Delete')];
  mix.vacuum = {startedMs: 0, endedMs: 25, wal: null, verbose: ''};
  assert.deepEqual(throughput(mix.operations, 0, 25), {
    durationMs: 25, expectedStarts: 2, started: 1, completed: 0, opsPerSecond: 0, maxLagMs: 1,
    backlogChange: 1, backlogAtEnd: 1,
  });
  assert.equal(phaseMetrics(mix)?.vacuum?.afterEnded?.maxLagMs, 25);
  assert.equal(phaseMetrics(mix)?.operations.drainedAfterPlan, 1);
  mix.vacuum.endedMs = 150;
  mix.samples = [sample('before', 0, 0, 0), sample('opsEnd', 80, 3000, 2), sample('after', 150, 8000, 4)];
  const metrics = phaseMetrics(mix);
  assert.equal(metrics?.walBytesPerOp, 1500);
  assert.equal(metrics?.vacuum?.whileRunning?.durationMs, 60);
  assert.equal(metrics?.vacuum?.afterEnded, null);
  assert.equal(metrics?.vacuum?.tailClusterWalLsnBytes, 5000);
});

test('autovacuum overlap clips completed work to the phase and excludes the manual lane', () => {
  const mix = phase('M2', 3000, 2);
  mix.samples[1].vacuum.push({pid: 20, schemaname: 'public', relname: 'messages', phase: 'heap',
    heap_blks_scanned: 20, heap_blks_total: 40, backend_type: 'client backend', query_start: new Date(10).toISOString()});
  Object.assign(mix.samples[1].tables.message_search_terms, {
    autovacuum_count: 1, total_autovacuum_time: 40, last_autovacuum: new Date(25).toISOString(),
  });
  const rows = phaseMetrics(mix)?.autovacuum;
  assert.equal(rows?.[0].overlap, false);
  assert.equal(rows?.[1].overlap, true);
  assert.equal(rows?.[1].estimatedOverlapMs, 25);
  assert.equal(rows?.[1].completedWorkMs, 40);
});
