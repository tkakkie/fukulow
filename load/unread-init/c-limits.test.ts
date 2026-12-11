import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { cMatrix, pointId } from './c-fixture.ts';
import { cLimitPins, cLimits, cPointCaps, cProbeTransactions, cSessionCap } from './c-limits.ts';

test('all points use the registered arm and pair caps', () => {
  const points = cMatrix(false);
  const expected = new Map([[21, [45, 135, 270]], [25, [75, 210, 420]], [26, [75, 140, 280]],
    [27, [75, 140, 280]], [28, [45, 95, 190]]]);
  assert.equal(points.length, 28);
  for (const [index, point] of points.entries()) {
    const { setup, arm, pair } = cPointCaps(point);
    assert.deepEqual([setup, arm, pair].map(duration => duration / 60_000), expected.get(index + 1) ?? [15, 25, 50]);
    const dense = index >= 24 && index <= 26;
    const tx = cProbeTransactions(point);
    assert.match(tx.access, dense ? /statement_timeout='3000000ms'; SET LOCAL lock_timeout='840000ms'/
      : /statement_timeout='850s'; SET LOCAL lock_timeout='840s'/);
    assert.match(tx.sender, new RegExp(dense ? "statement_timeout='3300000ms'; SET LOCAL lock_timeout='3150000ms'"
      : "statement_timeout='850s'; SET LOCAL lock_timeout='840s'"));
    assert.equal(tx.endAccess, dense ? "SET LOCAL statement_timeout='850000ms';" : '');
  }
  assert.equal(cLimits.rendezvous, 10_000);
  assert.equal(cLimits.sql.gcAndMark, 5_000);
});

test('A/A, cleanup, sessions, and each extension have fixed pinned limits', () => {
  const points = cMatrix(false);
  assert.deepEqual(cLimits.aa, { readArm: 900_000, point25Template: 3_180_000 });
  assert.equal(cLimits.session.cleanup, 600_000);
  assert.equal(cSessionCap(true, points), 48 * 3_600_000);
  assert.equal(cSessionCap(false, points), 96 * 3_600_000);
  const selected = [pointId(points[20]), pointId(points[24])];
  for (const [i, addedPairs] of [5, 15, 75].entries()) {
    assert.equal(cSessionCap(false, points, selected, i + 2), (60 + (270 + 420) * addedPairs) * 60_000);
  }
  assert.throws(() => Object.assign(cLimits.points[25], { arm: 1 }), TypeError);
  assert.throws(() => Object.assign(cLimits.sql.denseOverlap, { lock: 1 }), TypeError);
  assert.equal(cLimitPins.limitsSha256, createHash('sha256').update(JSON.stringify(cLimits)).digest('hex'));
});
