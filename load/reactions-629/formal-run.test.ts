import assert from 'node:assert/strict';
import test from 'node:test';
import { runFormalReplay, runFormalWrites } from './formal-run.ts';

const go = 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1';

test('formal P-R6 provisions both replay arms and retains INVALID replay evidence', async () => {
  const order: string[] = [];
  const records = new Map<string, unknown>();
  const status = await runFormalReplay(go, async (arm, { cell, reactors }, run) => {
    order.push(`open ${arm} ${cell}-${reactors}`);
    if (arm === 'A') throw new Error('Fixture failed');
    try {
      return await run({ arm } as Parameters<typeof run>[0]);
    } finally {
      order.push(`close ${arm}`);
    }
  }, (name, value) => records.set(name, value), new AbortController().signal, [], () => assert.fail('Point never opened'));

  assert.deepEqual(order, ['open B a-0', 'open A a-0', 'close B']);
  assert.equal(status, 'INVALID');
  assert.deepEqual(records.get('results'), {
    status, suite: 'P-R6', go, stoppedAt: { cell: 'a', reactors: 0 }, completed: [], reason: 'Fixture failed',
    quietWait: {
      blocks: { count: 0, totalMs: 0, maxMs: 0, entries: [] },
      timelineProbes: { count: 0, totalMs: 0, maxMs: 0, entries: [] },
    },
  });
  assert.deepEqual(records.get('formal'), {
    status, suite: 'P-R6', go, replay: 'INVALID', issues: ['replay: Fixture failed'],
  });
});

test('formal P-R3 retains both D6 verdicts and requires write latency evidence', async () => {
  const order: string[] = [];
  const records = new Map<string, unknown>();
  const status = await runFormalWrites(go, async arm => {
    order.push(arm);
    return arm === 'A' ? 'INVALID' : 'PASS';
  }, () => 'FAIL', (name, value) => records.set(name, value), []);
  assert.deepEqual(order, ['B', 'A']);
  assert.deepEqual(records.get('formal'), {
    status: 'INVALID', suite: 'P-R3', go, reclaim: { B: 'PASS', A: 'INVALID' }, latency: 'FAIL', issues: [],
  });
  assert.equal(status, 'INVALID');
  assert.equal(await runFormalWrites(go, async () => 'PASS', () => 'INVALID', () => {}, []), 'INVALID');
  assert.equal(await runFormalWrites(go, async () => 'PASS', () => 'PASS', () => {}, []), 'PASS');
});
