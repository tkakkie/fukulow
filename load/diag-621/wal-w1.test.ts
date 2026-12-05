import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateW1Case, w1PlanFacts } from './wal/wal-w1.ts';

test('W1 case validation rejects null and JSON primitives with the INVALID message', () => {
  for (const value of [null, 42, 'case', true, false]) {
    assert.throws(() => validateW1Case(value), { message: 'INVALID #1303 W1 page parameters' });
  }
});

test('W1 comparison uses recursive plan shape and work counters rather than time or cache state', () => {
  const scan = { 'Node Type': 'Index Only Scan', 'Index Name': 'message_search_terms_lookup', 'Actual Rows': 21,
    'Actual Loops': 2, 'Heap Fetches': 0, 'Index Searches': 2, 'Shared Hit Blocks': 7 };
  const plan = { 'Node Type': 'Limit', 'Actual Rows': 21, 'Actual Loops': 1, Plans: [scan] };
  assert.deepEqual(w1PlanFacts(plan), w1PlanFacts({ ...plan, Plans: [{ ...scan, 'Shared Hit Blocks': 0, 'Shared Read Blocks': 7 }] }));
  for (const changed of [{ 'Index Name': 'message_search_terms_maintenance' }, { 'Heap Fetches': 1 }, { 'Index Searches': 3 }])
    assert.notDeepEqual(w1PlanFacts(plan), w1PlanFacts({ ...plan, Plans: [{ ...scan, ...changed }] }));
});
