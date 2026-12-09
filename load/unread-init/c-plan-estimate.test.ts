import assert from 'node:assert/strict';
import test from 'node:test';
import { cOptions } from './c-options.ts';
import { planEstimate } from './c-plan-estimate.ts';

test('plan-only estimate charges the warmup execution of every cell and mode', () => {
  const { points } = cOptions(['--estimate', '--plan-only']);
  const e = planEstimate(points);
  assert.equal(e.executedPlans, e.capturedPlans / e.plansPerCell * (e.plansPerCell + 1));
  assert.ok(e.executedPlans > e.capturedPlans);
});
