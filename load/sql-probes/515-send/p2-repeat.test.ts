import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rate, workload } from './config.ts';
import { p2Order, p2Reading, requireRepeatTerms, runWindows } from './p2-repeat.ts';
import { requireCleanWindow } from './rust-validity.ts';

const summaries = (p95s: number[], sP95 = 1.5) => {
  let next = 0;
  return p2Order.map(({ arm, id }) => ({ arm, windowId: id, appPhasesMs: { commit: { p95: arm === 'R' ? p95s[next++] :
    arm === 'S' ? sP95 : 999 } } }));
};

test('P2 uses ten uniquely named short windows at the existing rate with B at both ends', () => {
  assert.deepEqual(p2Order.map(w => w.arm), ['B', 'S', 'R', 'R', 'S', 'S', 'R', 'R', 'S', 'B']);
  assert.equal(new Set(p2Order.map(w => w.id)).size, 10);
  assert.ok(p2Order.every(w => w.body === 'short'));
  assert.deepEqual(workload('probe'), { seconds: 20, shortWarmup: 5, perChannel: 5000 });
  assert.deepEqual(workload('rehearsal'), { seconds: 2, shortWarmup: 1, perChannel: 25 });
  assert.equal(rate, 100);
});

test('pairs are adjacent, B is excluded, and the inclusive rule needs three of four', () => {
  const result = p2Reading(summaries([3, 3, 3, 2.99]));
  assert.deepEqual(result.pairs.map(p => [p.sWindow, p.rWindow]), [
    ['short-02-S', 'short-03-R'], ['short-05-S', 'short-04-R'],
    ['short-06-S', 'short-07-R'], ['short-09-S', 'short-08-R'],
  ]);
  assert.equal(result.reading, 'reproduced');
  assert.equal(p2Reading(summaries([3, 3, 2.99, 2.99])).reading, 'inconclusive');
  assert.equal(p2Reading(summaries([3, 2.99, 2.99, 2.99])).reading, 'not reproduced');
  assert.equal(p2Reading(summaries([3, 3, 3, 3], 1.501)).reading, 'not reproduced');
  assert.throws(() => p2Reading(summaries([3, 3, 3, 3]).toReversed()), /out-of-order/);
  assert.throws(() => p2Reading(summaries([3, 3, 3, 3]).slice(0, -1)), /Missing/);
});

test('an existing validity failure stops the sequence immediately and the window is never retried', async () => {
  const started: string[] = [], complete: string[] = [];
  await assert.rejects(runWindows(p2Order, async w => {
    started.push(w.id);
    requireCleanWindow({ lsnBytes: 1, pgStatWal: { records: 1, fpi: 0, bytes: 1 }, relationBytesDelta: 0,
      autovacuumInside: [], autovacuumAllTables: 0, checkpointsInside: started.length === 3 ? 1 : 0,
      statsReset: false }, 'never', 'never');
    return { arm: w.arm, appPhasesMs: {} };
  }, w => { complete.push(w.id); }), /Checkpoint/);
  assert.deepEqual(started, p2Order.slice(0, 3).map(w => w.id));
  assert.deepEqual(complete, started.slice(0, 2));
});

test('a cross-window term mismatch stops before the next window', async () => {
  const seen: string[] = [];
  let terms: readonly string[] | undefined;
  await assert.rejects(runWindows(p2Order, async w => {
    seen.push(w.id);
    return { arm: w.arm, termHex: [w.arm === 'S' ? '6162' : '6163'], appPhasesMs: {} };
  }, (_, result) => { terms = requireRepeatTerms(terms, result); }), /term sets differ/);
  assert.deepEqual(seen, p2Order.slice(0, 3).map(w => w.id));
});
