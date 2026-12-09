import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cellId, type Cell } from './plan.ts';
import type { CellRun } from './records.ts';
import { stageSOrder, tails } from './stage-s-plan.ts';
import { evaluateR1, interpolateGain, materialGain, stageSReport } from './stage-s-report.ts';

test('the schedule maps unsafe rows to distinct V1 cells alongside the fixed anchors', () => {
  const schedule = stageSOrder([{cell: 'T1-224-V1', risk: 'AT RISK'}, {cell: 'M-L120-224-Vf', risk: 'OUT'},
    {cell: 'M-L120-224-V1', risk: 'AT RISK'},
    {cell: 'N-L29-20-V1', risk: 'AT RISK'}, {cell: 'M-L16-224-V1', risk: 'SAFE'}]);
  assert.deepEqual(tails, [0, 3000, 18000, 116000]);
  assert.equal(schedule.length, 3);
  for (const cycle of schedule) {
    assert.deepEqual(cycle.map(cellId).sort(), ['L1-224-V1', 'M-L120-224-V1', 'N-L29-20-V1', 'T1-224-V1', 'T4a-224-V1']);
  }
  assert.throws(() => stageSOrder([{cell: 'M-L120-224-Vf', risk: 'NOT EVALUATED'}]), /Missing #1395 risk/);
});

test('Stage S rejects retired fixture classes even if a stale row labels them SAFE', () => {
  for (const cell of ['T5-224-V1', 'R-L16-224-V1', 'R-L120-224-V1']) {
    for (const risk of ['SAFE', 'AT RISK', 'OUT']) {
      assert.throws(() => stageSOrder([{cell, risk}]), /Unexpected or duplicate #1395 cell/);
    }
  }
});

function productionRuns(cell: Cell, phase: CellRun['phase'], sampleTimes: number[][]): CellRun[] {
  const blocks = {read: 0, hit: 0};
  const stats = {termHeap: blocks, termIndex: blocks, messageHeap: blocks, messageIndexes: blocks, sharedRead: 0};
  const datum = {id: cell.query, scope: cell.scope, tokens: [], grams: [], ranked: [], counts: {},
    chosen: {}, saturated: 0, matches: 0};
  return sampleTimes.map((times, index) => ({
    cell, datum, cycle: index + 1, phase, block: 'P', wallMs: 0,
    data: {production: times.map(ms => ({ms, outcome: 'completed', wallMs: ms, stats})),
      warmOff: [], warmOn: undefined, cold: undefined, selection: undefined,
      postmaster: '', prepared: {generic: 4, custom: 0}},
  }));
}

test('warmMs uses cycle medians and warmSamples describes the pooled measurements', () => {
  const [[cell]] = stageSOrder([]);
  const runs = productionRuns(cell, 'S-0', [1, 2, 3].map(cycle => [10, cycle, cycle, 100]));
  const [zero] = stageSReport([cell], runs, new Map()).cells[0].levels;
  assert.equal(zero.warmMs, 2);
  assert.deepEqual(zero.warmSamples, {min: 1, median: 3, max: 100});
});

test('the report interpolates cold and warm gains at both decision tails for every cell', () => {
  const [cells] = stageSOrder([]);
  const runs = cells.flatMap((cell, index) => tails.flatMap((tail, level) => {
    const cold = 100 + 20 * level * (index + 1);
    const warm = 20 + 4 * level * (index + 1);
    return productionRuns(cell, `S-${tail}`, Array.from({length: 3}, () => [cold, warm, warm, warm]));
  }));
  const decisionTails = {T_D0: 1500, T_candidate: 10500};
  const report = stageSReport(cells, runs, new Map(), decisionTails);
  assert.deepEqual(report.decisionTails, decisionTails);
  assert.deepEqual(report.cells.map(row => row.decisionGains), cells.map((_, index) => ({
    T_D0: {coldMs: 10 * (index + 1), warmMs: 2 * (index + 1)},
    T_candidate: {coldMs: 30 * (index + 1), warmMs: 6 * (index + 1)},
  })));
  assert.equal(report.r1, stageSReport(cells, runs, new Map()).r1);
});

test('the report marks out-of-range decision tails NOT DECIDABLE', () => {
  const [[cell]] = stageSOrder([]);
  const runs = [
    ...productionRuns(cell, 'S-0', Array.from({length: 3}, () => [100, 20, 20, 20])),
    ...productionRuns(cell, 'S-3000', Array.from({length: 3}, () => [120, 24, 24, 24])),
  ];
  const report = stageSReport([cell], runs, new Map(), {T_D0: 1500, T_candidate: 116001});
  assert.deepEqual(report.cells[0].decisionGains, {T_D0: {coldMs: 10, warmMs: 2}, T_candidate: 'NOT DECIDABLE'});
});

test('the report records absent decision tails without selecting defaults', () => {
  const [cells] = stageSOrder([]);
  const report = stageSReport(cells, [], new Map());
  assert.equal(report.decisionTails, 'decision tails not given');
  assert.ok(report.cells.every(row => row.decisionGains === undefined));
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
