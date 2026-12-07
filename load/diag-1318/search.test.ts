import assert from 'node:assert/strict';
import test from 'node:test';
import { searchGain, loadStageS } from './search.ts';
import { evaluateR1 } from '../search-engines/d3r-diag/stage-s-report.ts';

const cell = {cell: 'T1-224-V1', levels: [
  {tail: 0, coldMs: 100, warmMs: 20, gain: {coldMs: 0, warmMs: 0}, risk: 'SAFE'},
  {tail: 3000, coldMs: 200, warmMs: 20, gain: {coldMs: 100, warmMs: 0}, risk: 'SAFE'},
  {tail: 18000, coldMs: 100, warmMs: 30, gain: {coldMs: 0, warmMs: 10}, risk: 'AT RISK'},
  {tail: 116000, coldMs: 100, warmMs: 20, gain: {coldMs: 0, warmMs: 0}, risk: 'SAFE'},
] as Parameters<typeof searchGain>[0]['levels']};

test('Stage S uses interpolation, the exact risk class at a measured tail, and no extrapolation', () => {
  assert.equal(searchGain(cell, 1500, 0), 'MATERIAL'); // 50 ms
  assert.equal(searchGain(cell, 1000, 0), 'NOT DECIDABLE'); // no interpolated risk classification
  assert.equal(searchGain(cell, 18000, 0), 'MATERIAL');
  assert.equal(searchGain(cell, 116000, 0), 'NOT MATERIAL');
  assert.equal(searchGain(cell, 116001, 0), 'NOT DECIDABLE');
  assert.equal(searchGain(cell, 0, -1), 'NOT DECIDABLE');
  assert.equal(searchGain(cell, NaN, 0), 'NOT DECIDABLE');
  assert.throws(() => loadStageS(new URL(import.meta.url).pathname), /hash mismatch/);
});

test('R1 considers a material gain at an intermediate measured tail', () => {
  assert.equal(evaluateR1([searchGain(cell, 3000, 0), searchGain(cell, 116000, 0)]), 'DO NOT EARLY REJECT');
  assert.equal(evaluateR1([searchGain(cell, 116000, 0)]), 'EARLY REJECT D');
});
