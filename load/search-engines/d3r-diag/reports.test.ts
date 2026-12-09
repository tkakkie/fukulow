import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sample } from './blocks.ts';
import { planFacts } from './explain.ts';
import { cells, type Cell } from './plan.ts';
import type { CellRun } from './records.ts';
import { report1394 } from './report-1394.ts';
import { report1395 } from './report-1395.ts';
import { stageSCells } from './stage-s-plan.ts';

const fixtureLimitation = 'not representable on the W1 fixture; not verified safe';

function production(cell: Cell, ms: number, gramTotal = 2): CellRun[] {
  const sample: Sample = {ms, wallMs: ms, outcome: 'completed',
    stats: {termHeap: {read: 0, hit: 0}, termIndex: {read: 0, hit: 0}, messageHeap: {read: 0, hit: 0},
      messageIndexes: {read: 0, hit: 0}, sharedRead: 0}};
  const warm = {...sample, facts: planFacts({Plan: {'Node Type': 'Result', 'Actual Rows': 1, 'Actual Loops': 1},
    'Execution Time': ms, 'Planning Time': 0})};
  const datum = {id: cell.query, scope: cell.scope, grams: Array.from({length: gramTotal}, (_, i) => String(i)),
    counts: {api: 16384}, chosen: {16384: 'api'}, saturated: 2, matches: 21, tokens: ['api'], ranked: ['api']};
  return [1, 2, 3].map(cycle => ({cell, datum, cycle, phase: 'W1', block: 'P', wallMs: ms,
    data: {production: [sample, sample, sample, sample], warmOff: [warm, warm, warm], warmOn: warm,
      cold: undefined, selection: undefined, postmaster: 'test', prepared: {generic: 8, custom: 0}}}));
}

test('D1 judges measured classes after census exclusions and still detects missing data', () => {
  const runs = cells().filter(cell => cell.query === 'T1' && cell.scope === 224 && ['V1', 'Vf'].includes(cell.variant))
    .flatMap(cell => production(cell, 30));
  const v4 = {status: 'NOT RUN', reason: 'V4 SQL failed'} as const;
  const excluded = report1394(runs, [], {}, true, ['T2a', 'T2b', 'T3'], v4);
  assert.equal(excluded.verdict, 'keep');
  assert.deepEqual(excluded.d1?.find(row => row.query === 'T3'), {query: 'T3', status: 'excluded by census'});
  assert.deepEqual(excluded.d3d4?.find(row => row.variant === 'V4'), {variant: 'V4', ...v4,
    eligible: false, effective: false, t1WarmReduction: null});

  const missing = report1394(runs, [], {}, true, ['T2a', 'T2b'], v4);
  assert.equal(missing.verdict, 'NOT EVALUATED');
  assert.deepEqual(missing.d1?.find(row => row.query === 'T3'), {query: 'T3', status: 'missing data',
    warmMs: null, coldMs: null, material: false});

  const allExcluded = report1394([], [], {}, true, ['T1', 'T2a', 'T2b', 'T3'], v4);
  assert.equal(allExcluded.verdict, 'NOT EVALUATED');
  assert.deepEqual(excluded.d1?.map(row => row.query), ['T1', 'T2a', 'T2b', 'T3']);
  assert.deepEqual(excluded.fixtureLimitations, {T5: fixtureLimitation});
});

test('L254 substitute contributes its actual gram count to the matching risk boundary', () => {
  const find = (query: string) => cells().find(c => c.query === query && c.variant === 'V1' && c.scope === 224)!;
  const report = report1395([
    ...production(find('M-L120'), 1600, 120),
    ...production(find('M-L254'), 2000, 137),
  ], true);
  assert.equal(report.tables.find(row => row.label === 'M-L254')?.gramTotal, 137);
  assert.deepEqual(Array.isArray(report.matching) && report.matching.find(row => row.scope === 224),
    {scope: 224, atRisk: 120, out: 137});
});

test('fixture limitations never become risk rows or Stage S inputs', () => {
  const nearMiss = cells().find(c => c.query === 'N-L29' && c.scope === 224)!;
  const staleRuns = ['R-L16', 'R-L120'].flatMap(query =>
    production({...nearMiss, query} as unknown as Cell, 30));
  const report = report1395([...production(nearMiss, 1600, 29), ...staleRuns], true);
  assert.deepEqual(report.fixtureLimitations, {'R-L16': fixtureLimitation, 'R-L120': fixtureLimitation});
  assert.deepEqual(report.tables.map(({cell, risk}) => ({cell, risk})), [{cell: 'N-L29-224-V1', risk: 'AT RISK'}]);
  assert.deepEqual(report.nearMissAndRare, [{label: 'N-L29', scope: 224, risk: 'AT RISK'}]);
  assert.deepEqual(stageSCells(report.tables).map(cell => cell.query), ['T1', 'L1', 'T4a', 'N-L29']);
});
