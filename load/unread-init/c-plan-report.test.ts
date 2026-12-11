import assert from 'node:assert/strict';
import test from 'node:test';
import { pointId, type CPoint } from './c-fixture.ts';
import { planPoint, planReport, planSummaryTable } from './c-plan-report.ts';
import { plansPerCell } from './c-plan-trial.ts';
import { readCases, readStages } from './c-reads.ts';
import type { Plan, PlanFlag } from './plans.ts';
import { modes } from './reads.ts';
import type { PlanNode } from './c-plan-review.ts';

const point: CPoint = { operation: 'public', topics: 10000, members: 1000, stratum: 'original', lifecycle: true };
const id = pointId(point);
const relation = 'unread_snapshot_totals';
const scan: PlanFlag = { kind: 'broad-rescan', node: `Seq Scan ${relation}`, detail: 'snapshot lookup lacks full-key equality' };
const temp: PlanFlag = { kind: 'temp-io', node: 'execution', detail: '1 blocks read, 1 written' };

function trial(flags: PlanFlag[], elapsed: number) {
  const oracle = Object.fromEntries(readStages(point).flatMap(stage => ['parents', 'topic-positions', ...readCases(point).map(q => q.name)]
    .map(key => [`${stage}/${key}`, []])));
  const relations = Object.fromEntries(readStages(point).map(stage => [stage, { [relation]: { relpages: 1, reltuples: 10 } }]));
  const node: PlanNode = { 'Node Type': 'Seq Scan', 'Relation Name': relation, 'Actual Rows': 10, 'Actual Loops': 1, 'Plan Rows': 10 };
  const plan: Plan = { 'Execution Time': elapsed, Plan: node };
  const reads = readStages(point).flatMap(stage => readCases(point).flatMap(query => modes.map(mode => ({
    stage, cell: query.name, mode, flags: stage === 'baseline' && query.name === 'counts' && mode === 'custom' ? flags : [],
    plans: Array.from({ length: plansPerCell }, () => [plan]),
  }))));
  return { oracle, relations, reads, bindings: {}, path: { plans: [[plan]] },
    nested: { plans: [{ ...plan, 'Query Text': 'WITH admitted AS MATERIALIZED' }] } };
}

test('plan-only results use structural gates and have no timing verdict or samples', () => {
  const report = (eagerMs: number, cMs: number) => planReport([point], {
    [id]: planPoint(point, ['eager', 'c'], { eager: trial([temp], eagerMs), c: trial([scan], cMs) }),
  }, true);
  const result = report(1, 10000);
  assert.deepEqual(result, report(10000, 1));
  assert.doesNotMatch(JSON.stringify(result), /verdict|Execution Time|sampleMs|p95/i);
  assert.equal(result.label, 'PLAN REHEARSAL / NOT EVIDENCE');
  assert.equal(result.plansPerCell, 3);
  assert.deepEqual(result.records[id].oracleDifferences, []);
  const cell = result.records[id].cells[0];
  assert.deepEqual([cell.stage, cell.cell, cell.mode], ['baseline', 'counts', 'custom']);
  assert.deepEqual(cell.c.relations[relation], { relpages: 1, reltuples: 10 });
  assert.equal(cell.c.planNodes.length, 3);
  assert.deepEqual(cell.cOnlyFlags, [scan]);
  assert.deepEqual(cell.eagerOnlyFlags, [temp]);
  assert.equal(cell.eager.planStatus, 'inconclusive');
  assert.equal(cell.c.planStatus, 'fail');
  assert.match(planSummaryTable([point], result.summary), /\| Total \| 8 \| 0 \| 1 \| 1 \| 1 \|/);
});

test('plan-only reports oracle differences in both modes of the affected cell', () => {
  const eager = trial([], 1);
  const c = trial([], 1);
  delete c.oracle['baseline/counts'];
  const record = planPoint(point, ['c', 'eager'], { eager, c });
  assert.deepEqual(record.oracleDifferences, ['baseline/counts']);
  assert.deepEqual(record.cells.filter(cell => cell.oracleDifferences.length).map(cell => cell.mode), ['custom', 'generic']);
});
