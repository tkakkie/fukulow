import assert from 'node:assert/strict';
import test from 'node:test';
import { retrySetup, type Attempt } from './cell.ts';
import { cell } from './test-fixture.ts';

test('only a confirmed-cleanup setup failure gets one retry', () => {
  const first: Attempt = { cell: cell('M'), attempt: 1, sampled: false, cleanup: true, reasons: ['setup failure'] };
  assert.equal(retrySetup(first, false), true);
  assert.equal(retrySetup(first, true), false);
  for (const overrides of [{ attempt: 2 }, { sampled: true }, { cleanup: false }, { reasons: [] }]) {
    assert.equal(retrySetup({ ...first, ...overrides }, false), false);
  }
});
