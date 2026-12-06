import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeBracketMaintenance, judgeMaintenance } from './maintenance.ts';

const block = { startMs: 100, endMs: 200 };

test('requires both maintenance snapshots and rejects a worker seen only at the start', () => {
  const before = { atMs: 100, activeMaintenance: [] };
  const after = { atMs: 200, activeMaintenance: [] };
  const worker = { kind: 'autovacuum', startMs: 95, endMs: null, relation: 'public.messages' } as const;
  assert.deepEqual(judgeBracketMaintenance('rest-50', [], { ...before, activeMaintenance: [worker] }, after),
    { status: 'INVALID', reason: 'autovacuum overlaps timed block' });
  assert.equal(judgeBracketMaintenance('rest-50', [], { atMs: 100 }, after).status, 'INVALID');
  assert.equal(judgeBracketMaintenance('rest-50', [], before, { atMs: 200 }).status, 'INVALID');
  assert.equal(judgeBracketMaintenance('rest-50', [], before, after).status, 'PASS');
});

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

test('rejects overlapping maintenance on relations read by timed support SQL', () => {
  const watermark = { kind: 'autovacuum', relation: 'public.channel_message_sequences', startMs: 105, endMs: 115 } as const;
  const session = { ...watermark, kind: 'autoanalyze', relation: 'public.account_sessions' } as const;
  const accounts = { ...session, relation: 'public.accounts' };
  for (const surface of ['rest-50', 'rest-200'] as const) {
    assert.equal(judgeMaintenance(surface, block, [watermark]).status, 'INVALID');
    assert.equal(judgeMaintenance(surface, block, [session]).status, 'INVALID');
    assert.equal(judgeMaintenance(surface, block, [accounts]).status, 'PASS');
  }
  assert.equal(judgeMaintenance('websocket', block, [watermark]).status, 'INVALID');
  assert.equal(judgeMaintenance('websocket', block, [session]).status, 'PASS');
  assert.equal(judgeMaintenance('shared-refill', block, [watermark, session]).status, 'PASS');
});
