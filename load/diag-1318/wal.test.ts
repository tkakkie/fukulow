import assert from 'node:assert/strict';
import test from 'node:test';
import { withRetainedWal } from './wal.ts';

test('a failed WAL capture releases its slot before the next window', async () => {
  let retained = false;
  const stack = {
    retainWal() { assert.ok(!retained, 'duplicate WAL slot'); retained = true; },
    releaseWal() { retained = false; },
  };
  await assert.rejects(withRetainedWal(stack, async () => {
    assert.ok(retained);
    throw new Error('capture failed');
  }), /capture failed/);
  assert.equal(retained, false);
  assert.equal(await withRetainedWal(stack, async () => 42), 42);
  assert.equal(retained, false);

  retained = true;
  await assert.rejects(withRetainedWal(stack, async () => assert.fail('capture must not start')), /duplicate WAL slot/);
  assert.equal(retained, true);
});
