import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dueMs, lagMs, nextDispatchMs, pace } from './pacing.ts';

test('the 50/s plan skips elapsed slots and measures lag from the original due time', () => {
  assert.deepEqual([0, 1, 2, 1999].map(dueMs), [0, 20, 40, 39_980]);
  assert.equal(nextDispatchMs(0, -1), 0);
  assert.equal(nextDispatchMs(2, 4), 100);
  assert.equal(lagMs(2, 107), 67);
  assert.equal(nextDispatchMs(3, 5), 120);
  assert.equal(lagMs(3, 59), 0);
});

test('the scheduler dispatches nothing after the fixed plan ends', async () => {
  const operations: never[] = [];
  await pace([async () => assert.fail('operation dispatched outside plan')],
    [{kind: 'Edit', organization: 'o', message: 'm'}], ['body'], performance.now() - 100, new AbortController(), operations);
  assert.deepEqual(operations, []);
});
