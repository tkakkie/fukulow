import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostStability } from './host-profile.ts';
import { runReplaySuite, withReplayHostChecks } from './replay-runner.ts';

test('runs full Ubuntu checks outside the replay measurements and invalidates an end violation', async () => {
  const events: string[] = [];
  const host: HostStability = {
    name: 'Ubuntu', captureStart: () => assert.fail(), captureEnd: async () => assert.fail(), capture: async () => assert.fail(),
    async capturePoint(_, where) {
      assert.equal(where, events.length === 0 ? 'start' : 'end');
      return { valid: where === 'start' };
    },
  };
  await assert.rejects(withReplayHostChecks(host, (name, record) => {
    events.push(name);
    assert.deepEqual(record, { valid: name === 'host-initial' });
  }, async () => {
    events.push('measure');
  }), /INVALID Ubuntu host conditions at replay point end/);
  assert.deepEqual(events, ['host-initial', 'measure', 'host-final']);
});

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
