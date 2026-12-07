import assert from 'node:assert/strict';
import test from 'node:test';
import { runReplaySuite } from './replay-runner.ts';

test('records INVALID when a replay point returns no results', async () => {
  const saved: Record<string, unknown> = {};
  await assert.rejects(runReplaySuite(async () => [], (name, evidence) => { saved[name] = evidence; },
    () => assert.fail('Point never opened')),
    /Expected 16 replay results for a-0, received 0/);
  assert.deepEqual(saved.results, {
    status: 'INVALID', stoppedAt: { cell: 'a', reactors: 0 }, completed: [],
    quietWait: {
      blocks: { count: 0, totalMs: 0, maxMs: 0, entries: [] },
      timelineProbes: { count: 0, totalMs: 0, maxMs: 0, entries: [] },
    },
    reason: 'Expected 16 replay results for a-0, received 0',
  });
});
