import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { arms, bodies, workload } from './config.ts';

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
  assert.deepEqual(arms, ['B', 'A']);
  assert.equal(workload('probe').seconds, 20);
  assert.ok(workload('rehearsal').seconds < workload('probe').seconds);
});
