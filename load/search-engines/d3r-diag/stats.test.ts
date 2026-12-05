import assert from 'node:assert/strict';
import test from 'node:test';
import { delta, knownDelta, type Stats } from './stats.ts';

test('preflight compares both reads and hits, and rejects unrelated message I/O or a reset', () => {
  const empty = {read: 0, hit: 0};
  const start: Stats = {termHeap: empty, termIndex: {read: 10, hit: 12}, messageHeap: empty,
    messageIndexes: empty, sharedRead: 10};
  const after: Stats = {...start, termHeap: {read: 2, hit: 1}, termIndex: {read: 13, hit: 16}, sharedRead: 15};
  const plan = {sharedReads: 5, nodes: [{hits: 5}]};
  const observed = delta(start, after);
  assert.equal(observed.sharedRead, 5);
  assert.ok(knownDelta(observed, plan));
  assert.ok(!knownDelta(observed, {...plan, sharedReads: 6}));
  assert.ok(!knownDelta(observed, {...plan, nodes: [{hits: 6}]}));
  assert.ok(!knownDelta({...observed, messageHeap: {read: 1, hit: 0}}, plan));
  assert.throws(() => delta(after, start), /reset/);
});
