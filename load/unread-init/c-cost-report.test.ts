import assert from 'node:assert/strict';
import test from 'node:test';
import { costReport } from './c-cost-report.ts';
import type { CostTrial } from './c-cost-trial.ts';
import { cMatrix } from './c-fixture.ts';
import { readCases, readStages } from './c-reads.ts';

const point = cMatrix(false)[24];
const revision = 'a'.repeat(40);
const oracle = Object.fromEntries(readStages(point).flatMap(stage =>
  ['parents', 'topic-positions', ...readCases(point).map(cell => cell.name)].map(section => [`${stage}/${section}`, []])));
const eager: CostTrial = { metrics: {
  outcome: 'completed', elapsedMs: 5000, cappedDuring: null, fixtureSeedMs: 1000, accessMutationMs: 3000,
  topicReadPositionsAfter: 10010000, topicReadPositionsWritten: 10000000,
}, oracle };
const c: CostTrial = { metrics: { ...eager.metrics, topicReadPositionsAfter: 10000, topicReadPositionsWritten: 0 }, oracle };

test('cost.json reports scheduled arms and the plan oracle comparison without a verdict', () => {
  assert.deepEqual(costReport(point, 24, revision, 14400, { c, eager }, true), {
    label: 'DIAGNOSTIC / NOT EVIDENCE', point: 'public-10000x1000-at-cutoff', revision, capSeconds: 14400, complete: true,
    order: ['eager', 'c'], arms: [{ arm: 'eager', ...eager.metrics }, { arm: 'c', ...c.metrics }], oracleDifferences: [],
  });
  const different = { ...c, oracle: { ...oracle, 'baseline/counts': [1] } };
  assert.deepEqual(costReport(point, 24, revision, 14400, { eager, c: different }, true).oracleDifferences, ['baseline/counts']);
});

test('a cap is reportable with no paired oracle comparison', () => {
  const capped: CostTrial = { metrics: { ...eager.metrics, outcome: 'cap-reached', elapsedMs: 5000,
    cappedDuring: 'access-mutation', topicReadPositionsAfter: null, topicReadPositionsWritten: null } };
  const report = costReport(point, 24, revision, 5, { eager: capped, c }, true);
  assert.equal(report.arms[0].outcome, 'cap-reached');
  assert.equal(report.complete, true);
  assert.equal(report.oracleDifferences, null);
});
