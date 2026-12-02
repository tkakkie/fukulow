import assert from 'node:assert/strict';
import test from 'node:test';
import { comparison, medianOfThree, throughputRate } from './reconnect-212/throughput.ts';

test('reconnect comparison marks an adjacent drop strictly greater than 5 percent', () => {
  assert.equal(medianOfThree([98, 112, 100]), 100);
  assert.throws(() => medianOfThree([100, 101]));
  assert.deepEqual(comparison(null, 100), { drop_fraction: null, step_over_5_percent: false });
  assert.equal(comparison(100, 95).step_over_5_percent, false);
  assert.equal(comparison(100, 94.99).step_over_5_percent, true);
  assert.equal(comparison(94.99, 100).step_over_5_percent, false);
});

test('reconnect comparison rejects invalid or incomplete runs', () => {
  const row = {
    record: 'reconnect_probe', phase: 'throughput', invalid: false, completed: true,
    workers: 2, rounds: 2, successes: 4, subscription_errors: 0, handshake_errors: 0,
    abnormal_disconnects: 0, intended_refusals: { total: 0 }, successes_per_s: 80,
  };
  assert.equal(throughputRate(JSON.stringify(row), 2, 2), 80);
  for (const update of [{ invalid: true }, { completed: false }, { successes: 3 },
    { subscription_errors: 1 }, { abnormal_disconnects: 1 }, { handshake_errors: 1 }]) {
    assert.throws(() => throughputRate(JSON.stringify({ ...row, ...update }), 2, 2));
  }
  assert.throws(() => throughputRate(`${JSON.stringify(row)}\n${JSON.stringify(row)}`, 2, 2));
});
