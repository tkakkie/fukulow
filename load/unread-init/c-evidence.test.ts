import assert from 'node:assert/strict';
import test from 'node:test';
import { gcChunk, lifecycleTotals, positionTables, rowDelta, type RowStats } from './c-accounting.ts';
import { workerControl, type Update } from './c-control.ts';
import { assertInitializer, proveInitializer, verifyAccessRows } from './c-evidence.ts';
import { assertRoute, cFixture, cMatrix, historicalPairs, useSnapshot, type CPoint } from './c-fixture.ts';
import { checkGcHold, gcProgress, gcVisits, overlaps } from './c-gc.ts';
import { cPlanFlags } from './c-plans.ts';
import { requirePlanCounters } from './c-reads.ts';
import { Database } from './database.ts';
import type { Plan } from './plans.ts';

const zero: CPoint = { operation: 'public', topics: 10, members: 100, stratum: 'original', lifecycle: true };
const cutoff: CPoint = { ...zero, stratum: 'at-cutoff' };
const over: CPoint = { ...zero, stratum: 'over-cutoff', lifecycle: false };
const legacy = (density: number) => ({ pointers: 0, headers: 0, totals: 0, own: 0, admitted: 100, explicit: 1000, density });
const shared = (density: number) => ({ pointers: 100, headers: 1, totals: 10, own: density, admitted: 100, explicit: 0, density });

test('the GC hold ceiling is a valid FAIL only for a complete bracket above 5 s', () => {
  const fail = (reason: string): never => { throw new Error(`FAIL: ${reason}`); };
  checkGcHold(5000, fail, {});
  assert.throws(() => checkGcHold(5000.01, fail, {}), /FAIL: GC lock bracket exceeds limit/);
  assert.throws(() => checkGcHold(-1, fail, {}), /invalid GC hold bracket/);
  assert.throws(() => checkGcHold(NaN, fail, {}), /invalid GC hold bracket/);
});

test('the approved 100-Member and inclusive 5% boundaries are proved by durable rows and counters', () => {
  assert.deepEqual([historicalPairs(zero), historicalPairs(cutoff), historicalPairs(over)], [0, 50, 51]);
  assert.equal(useSnapshot(cutoff, true), true);
  assert.equal(useSnapshot({ ...cutoff, members: 99 }, true), false);
  assert.equal(useSnapshot(over, true), false);
  assert.equal(useSnapshot(cutoff, false), false);
  assertRoute(cutoff, true, shared(50));
  assertRoute(cutoff, false, legacy(50));
  assertRoute(over, true, legacy(51));
  assert.throws(() => assertRoute(over, true, shared(51)), /unexpected route/);
  assert.throws(() => assertRoute(cutoff, true, legacy(50)), /unexpected route/);
  assert.match(cFixture(over), /generate_series\(1,51\)/);
  const before = { initialize: 0, ordinals: 0 };
  assertInitializer(cutoff, true, before, { initialize: 1, ordinals: 100 });
  assertInitializer(over, true, before, { initialize: 1, ordinals: 1101 });
  assertInitializer(cutoff, false, before, { initialize: 0, ordinals: 1101 });
  assert.throws(() => assertInitializer(cutoff, true, before, { initialize: 1, ordinals: 101 }), /initializer path/);
  assert.throws(() => assertInitializer(over, true, before, { initialize: 0, ordinals: 1101 }), /initializer path/);
});

test('initializer validation reports its failing phase before clone cleanup', async t => {
  const db = new Database();
  t.mock.method(db, 'clone', () => {});
  const drop = t.mock.method(db, 'drop', () => {});
  t.mock.method(db, 'sql', () => '{"fixture":0,"other":0}');
  const updates: Update[] = [];
  const control = workerControl(update => updates.push(update), () => {});
  await assert.rejects(proveInitializer(db, 'c_path', 'seed', cutoff, true, control), /wrong switch state in c_path/);
  assert.deepEqual(updates.slice(1), [
    { type: 'stage', location: { phase: 'initializer-setup' } },
    { type: 'failure', error: 'Error: wrong switch state in c_path' },
    { type: 'stage', location: { phase: 'initializer-cleanup' } },
  ]);
  assert.equal(drop.mock.callCount(), 1);
});

const stats = (insert = 0, update = 0, remove = 0) => Object.fromEntries(positionTables.map(table =>
  [table, { insert, update, delete: remove }])) as RowStats;

test('the access writer only changes the expected unread tables and row kinds', () => {
  const access = stats();
  access.channel_read_positions.insert = 100;
  access.unread_snapshots.insert = 1;
  access.unread_snapshot_totals.insert = 10;
  access.unread_snapshot_own.insert = 50;
  verifyAccessRows(cutoff, true, access);
  access.topic_read_positions.insert = 1;
  assert.throws(() => verifyAccessRows(cutoff, true, access), /unexpected access rows/);
});

test('lifecycle counts updates and deletes; maintenance WAL and FPIs enter the totals', () => {
  const phase = (rows: RowStats, bytes: number) =>
    ({ rows, elapsedMs: 1, writerWal: { bytes, fpi: 1, records: 3 }, clusterWalBytes: bytes + 10 });
  const deltas = rowDelta(stats(1, 2, 3), stats(4, 4, 4));
  assert.deepEqual(deltas.topic_read_positions, { insert: 3, update: 2, delete: 1 });
  assert.throws(() => rowDelta(stats(1), stats(0)), /invalid statistics delta/);
  assert.deepEqual(lifecycleTotals([phase(stats(3), 10), phase(stats(0, 1), 20),
    phase(stats(0, 0, 3), 30), phase(stats(0, 0, 1), 40), phase(stats(), 50)]),
  { rows: 40, writerWal: { bytes: 150, fpi: 5, records: 15 }, clusterWalBytes: 200 });
});

test('GC backlog must drain each batch, including exact-chunk retirement, within a fixed budget', () => {
  const backlog = (headers: number, totals: number, own: number, retired = 0) =>
    ({ headers, totals, own, retired, maxRetiredAgeMs: Number(retired) });
  const initial = backlog(1, 10000, 500000);
  const removedChunk = backlog(1, 10000, 500000-gcChunk, 1);
  const quiet = backlog(0, 0, 0);
  assert.equal(gcVisits(10000, 500000), 125);
  assert.equal(gcVisits(10, gcChunk - 10), 2);
  assert.equal(gcProgress(initial, removedChunk, true), true);
  assert.equal(gcProgress(removedChunk, removedChunk, true), false);
  assert.equal(gcProgress(removedChunk, quiet, true), false);
  assert.equal(gcProgress(backlog(1, 0, 0, 1), quiet, true), true);
  assert.equal(gcProgress(quiet, quiet, false), true);
  assert.equal(gcProgress(quiet, initial, false), false);
  assert.equal(overlaps({ start: 1, end: 3 }, { start: 2, end: 4 }), true);
  assert.equal(overlaps({ start: 1, end: 3 }, { start: 4, end: 5 }), false);
});

type Node = Plan['Plan'] & Record<string, unknown>;
const node = (type: string, extra: Record<string, unknown> = {}): Node =>
  ({ 'Node Type': type, 'Actual Rows': 1, 'Actual Loops': 1, ...extra });
const key = ['organization_id', 'channel_id', 'frontier', 'snapshot_id', 'topic_id'].map(c => `${c} = $1`).join(' AND ');
const totals = node('Index Only Scan', { 'Relation Name': 'unread_snapshot_totals', 'Actual Loops': 10, 'Index Cond': key });
const plan = (n: Node): Plan => ({ 'Execution Time': 1, Plan: n });

test('prepared counters prove one warmup and each repetition in both plan modes', () => {
  const correct = [
    { name: 'counts', custom_plans: 44, generic_plans: 44 },
    { name: 'projection', custom_plans: 132, generic_plans: 132 },
    { name: 'newer', custom_plans: 44, generic_plans: 44 },
  ] as const;
  requirePlanCounters(cutoff, 21, [...correct]);
  assert.throws(() => requirePlanCounters(cutoff, 21, [...correct.slice(1)]), /missing prepared/);
  assert.throws(() => requirePlanCounters(cutoff, 21, [{ ...correct[0], generic_plans: 42 }, ...correct.slice(1)]), /prepared plan counts/);
});

test('plan validation rejects RLS-key omissions, scoped range rescans, off-page probes and Messages counts', () => {
  const limited = (positions: Node) => plan(node('Nested Loop', { 'Subplan Name': 'CTE page_positions',
    Plans: [node('Limit', { 'Actual Rows': 10 }), positions] }));
  assert.deepEqual(cPlanFlags(limited(totals), 'projection', 100, 1, 51), []);
  assert.deepEqual(cPlanFlags(plan({ ...totals, 'Actual Loops': 0 }), 'counts', 100, 1, 51), []);
  assert.match(cPlanFlags(plan(totals), 'projection', 100, 1, 51)[0].detail, /bounded page/);
  assert.ok(cPlanFlags(limited({ ...totals, 'Actual Loops': 52 }), 'projection', 100, 1, 51).length);
  assert.match(cPlanFlags(plan({ ...totals, 'Index Cond': 'organization_id = $1' }), 'counts', 100, 1, 51)[0].detail, /full-key/);
  assert.match(cPlanFlags(plan({ ...totals, 'Index Cond': 'topic_id = $1' }), 'counts', 100, 1, 51)[0].detail, /Organization/);
  assert.match(cPlanFlags(plan({ ...totals, 'Index Cond': key.replace('organization_id = $1',
    "organization_id = '00000000-0000-0000-0000-000000000001'::uuid") }), 'counts', 100, 1, 51)[0].detail, /Organization/);
  assert.ok(cPlanFlags(plan(node('Seq Scan', { 'Relation Name': 'messages' })), 'counts', 100, 1, 51)
    .some(f => f.kind === 'count-messages'));
  assert.ok(cPlanFlags(plan(node('Materialize', { 'Actual Rows': 100000, 'Actual Loops': 4 })), 'counts', 100, 1, 51)
    .some(f => f.kind === 'broad-rescan'));
  assert.ok(cPlanFlags(plan(node('Sort', { 'Temp Written Blocks': 2 })), 'projection', 100, 1, 51)
    .some(f => f.kind === 'temp-io'));
  assert.equal(cMatrix(true, true).every(p => p.topics === 10 && p.members === 100), true);
});

test('counts and projection plans reject snapshot header references even in unexecuted branches', () => {
  const header = { 'Relation Name': 'unread_snapshots', 'Actual Loops': 0 };
  for (const query of ['counts', 'projection'] as const) {
    for (const type of ['Seq Scan', 'Index Only Scan', 'Bitmap Heap Scan']) {
      const branch = node('Nested Loop', { Plans: [node(type, header)] });
      assert.deepEqual(cPlanFlags(plan(branch), query, 100, 1, 51), [
        { kind: 'broad-rescan', node: `${type} unread_snapshots`, detail: 'read plan references the snapshot header' },
      ]);
    }
  }
});
