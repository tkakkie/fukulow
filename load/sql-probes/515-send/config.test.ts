import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { bodies, runOrder, workload } from './config.ts';

test('P1 matches the U2 long body shape and limits the control alphabet to four scalars', () => {
  for (const body of [bodies.original, bodies.control]) {
    assert.equal(Buffer.byteLength(body), 16_000);
    assert.equal([...body].length, 4_000);
    assert.ok([...body].every(scalar => Buffer.byteLength(scalar) === 4));
  }
  assert.equal(createHash('sha256').update(bodies.original).digest('hex'), 'daa40de4c912cd654cbba24c545ab01bdcd4dd3782114b0412bfb0e1b9d13cb0');
  assert.notEqual(bodies.original, bodies.control);
  assert.equal(new Set(bodies.control).size, 4);
  assert.equal(Buffer.byteLength(bodies.short), 17);
});

test('sampling windows have fixed durations and alternate from B to A', () => {
  assert.deepEqual(runOrder(false).map(({ arm, body }) => `${body}-${arm}`),
    ['original-B', 'original-A', 'control-B', 'control-A', 'short-B', 'short-A']);
  assert.deepEqual(workload('probe'), { seconds: 20, shortWarmup: 5, perChannel: 5000 });
  assert.deepEqual(workload('rehearsal'), { seconds: 2, shortWarmup: 1, perChannel: 25 });
});

test('the P1 rerun selects all three arms for each long body without a P2 window', () => {
  assert.deepEqual(runOrder(true).map(({ arm, body }) => `${body}-${arm}`),
    ['original-B', 'original-A', 'original-A1266', 'control-B', 'control-A', 'control-A1266']);
});
