import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnosticPlacement } from './pool-before-after-diagnostic-placement.ts';
import { diagnosticSequence, serverStageAMixedSequence, serverStageSequence } from './pool-before-after-diagnostic-plan.ts';
import { cellName } from './pool-before-after-fixed-limits.ts';
import { modePlan } from './pool-before-after-mode.ts';
import { plan } from './pool-before-after-summary.ts';

for (const [mode,arms,cells,placement,rehearsal] of [
  ['formal',['B','A'],['send-1-B','send-1-A','send-2-A','send-2-B','send-3-B','send-3-A',
    'mixed-1-B','mixed-1-A','mixed-2-A','mixed-2-B','mixed-3-B','mixed-3-A'],false,false],
  ['fixed-limits',['A'],['send-1-A','mixed-1-A','send-2-A','mixed-2-A','send-3-A','mixed-3-A'],true,false],
  ['rehearsal',['B','A'],['send-1-B','send-1-A','mixed-1-B','mixed-1-A'],false,true],
  ['fixed-limits-rehearsal',['A'],['send-1-A','mixed-1-A'],true,true],
] as const) test(`${mode} uses its registered cells and the full measurement path`,()=>{
  const run=modePlan(mode);
  assert.deepEqual(run.arms,arms);
  assert.deepEqual(run.cells.map(cellName),cells);
  assert.deepEqual(run.steps,plan());
  assert.equal(run.recordFixedMetrics,true);
  assert.equal(run.k6Dockerfile,'load/pool-before-after-k6.Dockerfile');
  assert.equal(run.k6BuildContext,'load');
  assert.deepEqual(run.placement,placement?diagnosticPlacement():undefined);
  assert.deepEqual(run.fixedPlacement,run.placement);
  assert.equal(run.batchSpec?.mode,mode);
  assert.equal(run.batchSpec?.platform,placement?'linux':'darwin');
  assert.deepEqual(run.batchSpec?.marks,rehearsal?{rehearsal:true,evidence:false}:undefined);
});

test('smoke and diagnostic retain their shorter plans and original generator',()=>{
  const smoke=modePlan('smoke');
  const placement=diagnosticPlacement(undefined,true);
  const diagnostic=modePlan('diagnostic',diagnosticSequence,placement);
  assert.deepEqual(smoke.arms,['B']);
  assert.deepEqual(smoke.cells.map(cellName),['send-1-B']);
  assert.deepEqual(smoke.steps,plan(true));
  assert.equal(smoke.placement,undefined);
  assert.deepEqual(diagnostic.arms,['B','A']);
  assert.deepEqual(diagnostic.cells,diagnosticSequence);
  assert.deepEqual(diagnostic.steps,plan(false,true));
  assert.equal(diagnostic.placement,placement);
  assert.deepEqual(modePlan('diagnostic',serverStageSequence).arms,['B','A']);
  assert.deepEqual(modePlan('diagnostic',serverStageAMixedSequence).arms,['A']);
  for (const run of [smoke,diagnostic]) {
    assert.equal(run.recordFixedMetrics,false);
    assert.equal(run.batchSpec,undefined);
    assert.equal(run.fixedPlacement,undefined);
    assert.equal(run.k6Dockerfile,'load/move/k6-diagnostic.Dockerfile');
    assert.equal(run.k6BuildContext,'load/move');
  }
});
