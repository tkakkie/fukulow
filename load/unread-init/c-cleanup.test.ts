import assert from 'node:assert/strict';
import test from 'node:test';
import { removeContainer } from './c-cleanup.ts';

test('cleanup finds a container that appears after the starting client was killed', async () => {
  const events: string[][] = [];
  let seen = false;
  let removed = false;
  await removeContainer('owned', performance.now() + 2000, true, async args => {
    events.push(args);
    if (args[0] === 'rm') {
      assert.deepEqual(args, ['rm', '-fv', 'owned']);
      removed = true;
      return '';
    }
    assert.ok(args.includes('name=^/owned$'));
    if (removed || !seen) {
      seen = true;
      return '';
    }
    return 'owned';
  }, 50);
  assert.deepEqual(events.map(args => args[0]), ['ps', 'ps', 'rm', 'ps']);
});
