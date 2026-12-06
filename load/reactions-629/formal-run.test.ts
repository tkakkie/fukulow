import assert from 'node:assert/strict';
import test from 'node:test';
import { runFormal } from './formal-run.ts';

test('formal runs provision both replay arms, retain INVALID evidence and run both D6 arms', async () => {
  const go = 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1';
  const order: string[] = [];
  const records = new Map<string, unknown>();
  const status = await runFormal(go, async (arm, { cell, reactors }, run) => {
    order.push(`open ${arm} ${cell}-${reactors}`);
    if (arm === 'A') throw new Error('Fixture failed');
    try {
      return await run({ arm } as Parameters<typeof run>[0]);
    } finally {
      order.push(`close ${arm}`);
    }
  }, async arm => {
    order.push(`reclaim ${arm}`);
    return arm === 'A' ? 'PASS' : 'FAIL';
  }, (name, value) => records.set(name, value), new AbortController().signal, []);

  assert.deepEqual(order, ['open B a-0', 'open A a-0', 'close B', 'reclaim B', 'reclaim A']);
  assert.equal(status, 'INVALID');
  assert.deepEqual(records.get('results'), {
    status, go, stoppedAt: { cell: 'a', reactors: 0 }, completed: [], reason: 'Fixture failed',
  });
  assert.deepEqual(records.get('formal'), {
    status, go, replay: 'INVALID', reclaim: { B: 'FAIL', A: 'PASS' }, issues: ['replay: Fixture failed'],
  });
});
