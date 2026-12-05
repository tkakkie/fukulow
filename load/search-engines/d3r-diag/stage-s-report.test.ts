import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cellId } from './plan.ts';
import { stageSOrder, tails } from './stage-s-plan.ts';
import { evaluateR1, interpolateGain, materialGain } from './stage-s-report.ts';

test('the schedule includes every unsafe reported cell, including Vf, alongside the fixed anchors', () => {
  const schedule = stageSOrder([{cell: 'T1-224-V1', risk: 'AT RISK'}, {cell: 'M-L120-224-Vf', risk: 'OUT'},
    {cell: 'N-L29-20-V1', risk: 'AT RISK'}, {cell: 'M-L16-224-V1', risk: 'SAFE'}]);
  assert.deepEqual(tails, [0, 3000, 18000, 116000]);
  assert.equal(schedule.length, 3);
  for (const cycle of schedule) {
    assert.deepEqual(cycle.map(cellId).sort(), ['L1-224-V1', 'M-L120-224-Vf', 'N-L29-20-V1', 'T1-224-V1', 'T4a-224-V1']);
  }
  assert.throws(() => stageSOrder([{cell: 'M-L120-224-Vf', risk: 'NOT EVALUATED'}]), /Missing #1395 risk/);
});

test('g(T) interpolates in range and does not extrapolate or fill a missing timing', () => {
  const points = tails.map((tail, i) => ({tail, gain: {coldMs: i * 20, warmMs: i === 3 ? null : i * 2}}));
  assert.deepEqual(interpolateGain(points, 1500), {coldMs: 10, warmMs: 1});
  assert.deepEqual(interpolateGain(points, 18000), {coldMs: 40, warmMs: 4});
  assert.deepEqual(interpolateGain(points, 67000), {coldMs: 50, warmMs: null});
  for (const tail of [-1, 116001, NaN]) assert.equal(interpolateGain(points, tail), 'NOT DECIDABLE');
});

test('R1 considers material gains at intermediate tails', () => {
  const zero = {coldMs: 100, warmMs: 20, risk: 'SAFE' as const};
  const levels = [150, 130, 125].map(coldMs => materialGain({...zero, coldMs}, zero).result);
  assert.deepEqual(levels, ['MATERIAL', 'NOT MATERIAL', 'NOT MATERIAL']);
  assert.equal(evaluateR1(levels), 'DO NOT EARLY REJECT');
  assert.equal(evaluateR1(levels.slice(1)), 'EARLY REJECT D');
  assert.equal(evaluateR1(['NOT DECIDABLE', ...levels.slice(1)]), 'NOT DECIDABLE');
});

test('material gain uses the absolute and relative thresholds or a change to SAFE', () => {
  const from = {coldMs: 1000, warmMs: 100, risk: 'SAFE' as const};
  assert.equal(materialGain(from, {...from, coldMs: 901, warmMs: 91}).result, 'NOT MATERIAL');
  assert.equal(materialGain(from, {...from, coldMs: 900}).result, 'MATERIAL');
  assert.equal(materialGain(from, {...from, warmMs: 90}).result, 'MATERIAL');
  assert.equal(materialGain({...from, coldMs: null, risk: 'OUT'}, from).result, 'MATERIAL');
  assert.equal(materialGain({...from, coldMs: null}, from).result, 'NOT DECIDABLE');
});
