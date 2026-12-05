import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeMaintenance } from './maintenance.ts';

const block = { startMs: 100, endMs: 200 };

test('ignores skipped checkpoints, maintenance outside the block and unrelated relations', () => {
  assert.equal(judgeMaintenance('rest-50', block, [
    { kind: 'skipped-checkpoint', startMs: 100, endMs: 200 },
    { kind: 'checkpoint', startMs: 80, endMs: 99 },
    { kind: 'checkpoint', startMs: 201, endMs: null },
    { kind: 'autovacuum', relation: 'public.operation_receipts', startMs: 90, endMs: 120 },
    { kind: 'autoanalyze', relation: 'other.messages', startMs: 101, endMs: null },
  ]).status, 'PASS');
});

test('rejects overlapping checkpoint, autovacuum, autoanalyze or missing logs', () => {
  for (const entry of [
    { kind: 'checkpoint', startMs: 95, endMs: 100 },
    { kind: 'checkpoint', startMs: 80, endMs: null },
    { kind: 'autovacuum', relation: 'public.messages', startMs: 200, endMs: null },
    { kind: 'autoanalyze', relation: 'public.message_reaction_counts', startMs: 105, endMs: 115 },
  ] as const) assert.equal(judgeMaintenance('shared-refill', block, [entry]).status, 'INVALID');
  assert.equal(judgeMaintenance('shared-refill', block, null).status, 'INVALID');
});
