import assert from 'node:assert/strict';
import test from 'node:test';
import { observedPageCalls } from './calibration-counts.ts';
import { observation } from './fixtures/statement-observation.ts';

test('calibration sees live-call deltas in the API role and reports missing or mismatched counts', () => {
  const before = observation('A');
  const after = { ...before, entries: before.entries.map((entry, i) => ({
    ...entry, calls: entry.calls + (i === 0 ? 3 : i === 1 ? 1 : 0),
  })) };
  const calls = observedPageCalls('A', 'rest-50', 1, before, after);
  assert.deepEqual(calls.map(row => [row.expected, row.actual, row.matches]), [
    [1, 3, false], [1, 1, true], [1, 0, false], [1, 0, false], [1, 0, false],
  ]);
  assert.equal(observedPageCalls('A', 'rest-50', 1, before, { ...after, entries: after.entries.slice(1) })[0].actual, null);
});
