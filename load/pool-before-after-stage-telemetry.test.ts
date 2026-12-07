import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bCommit } from './pool-before-after-args.ts';
import { diagnosticACommit } from './pool-before-after-diagnostic-plan.ts';
import { diagnosticPlacement } from './pool-before-after-diagnostic-placement.ts';
import { diagnosticTelemetry } from './pool-before-after-diagnostic-telemetry.ts';
import { aOnlyStages, commonStages, rawStageLines, stageCellInvalidation, stageRefusalIntervals, stageTelemetry, unmeasuredStages } from './pool-before-after-stage-telemetry.ts';

type StageRow = [number,number,number,number,number[],number,number[],number,number[]];
const empty: StageRow = [0,0,0,0,[],0,[],0,[]];
function frame(tick: number, arm: 'A'|'B' = 'B') {
  const names = arm==='A' ? [...commonStages,...aOnlyStages] : commonStages;
  return {build:arm==='A'?diagnosticACommit:bCommit,tick,seq:tick,monoNs:(tick+9)*1e9,wallMs:(tick+1)*1000,
    pools:{general:[20,4],...(arm==='A'?{send_preflight:[2,1],send_admitted:[4,2]}:{})},
    stages:Object.fromEntries(names.map(name=>[name,structuredClone(empty)]))};
}
const wire = (value:unknown) => 'POOL_STAGE_V1 '+JSON.stringify(value);
const measure = (...frames:unknown[]) => stageTelemetry(frames.map(wire),'B',bCommit,1100,3200);

test('stage summaries subtract the baseline, report upper bounds and include unfinished work', () => {
  const baseline = frame(0), first = frame(1), last = frame(2);
  baseline.stages.list_tx = [0,0,0,500,[0,1],0,[],0,[]];
  first.stages.list_tx = [5,500,0,1000,[0,2],1025,[1,1],0,[]];
  last.stages.list_tx = [2,1500,1,3000,[0,2,1,1],1025,[1,1],900,[0,1]];
  last.stages.list_general_hold = [2,1500,1,0,[],0,[],0,[]];
  last.stages.send_general_hold = [11,1100,0,0,[],0,[],0,[]];
  const result = measure(baseline,first,last);
  assert.equal(result.status,'valid');
  assert.equal(result.preWindowMs,100);
  assert.equal(result.unsampledTailMs,200);
  assert.equal(result.maxSampleGapMs,1000);
  assert.equal(result.lateSamples,0);
  const tx = result.stages.list_tx;
  assert.equal(tx.status,'measured');
  assert.deepEqual(tx.byOutcome?.ok,{count:2,totalNs:2500,p50UpperNs:1024,p95UpperNs:2048,p99UpperNs:2048,overflowCount:0});
  assert.equal(tx.byOutcome?.failed.count,1);
  assert.equal(tx.byOutcome?.cancelled.count,1);
  assert.equal(tx.all?.count,4);
  assert.equal(tx.peakInFlight,5);
  assert.equal(tx.oldestTrackedAgeLowerBoundMs,1500);
  assert.equal(tx.peakUntrackedAges,1);
  const firstTx = result.perSecond[0].stages.list_tx;
  assert.equal(firstTx.status,'measured');
  assert.equal(firstTx.byOutcome.cancelled.count,0);
  assert.deepEqual(result.perSecond[1].pools.general,{size:20,idle:4,holds:{list:2,send:11,signin:0},unattributedInUse:3});
  assert.equal(result.stages.signin_hash.status,'not measured');
  assert.equal(result.stages.list_admission.status,'absent');
  assert.equal(unmeasuredStages('A').list_admission.status,'not measured');
});

test('stage streams reject malformed, missing, regressing and mismatched snapshots', () => {
  const baseline = frame(0), first = frame(1), last = frame(2);
  const invalid = (result:ReturnType<typeof stageTelemetry>,reason:RegExp) => {
    assert.equal(result.status,'invalid');
    assert.match(result.reason,reason);
    assert.ok(!('stages' in result));
  };
  invalid(stageTelemetry([],'B',bCommit,1100,3200),/pre-window/);
  invalid(stageTelemetry([wire(baseline),'POOL_STAGE_V1 {bad','timestamped garbage'],'B',bCommit,1100,3200),/Malformed/);
  invalid(stageTelemetry([wire(baseline),wire(first)],'B',bCommit,1100,5100),/final/);
  invalid(measure(baseline,first,first),/Noncontiguous stage snapshot sequence/);
  invalid(measure(baseline,{...first,tick:0},last),/Regressing stage snapshot tick/);
  invalid(measure(baseline,{...first,build:diagnosticACommit},last),/build-id mismatch/);
  invalid(measure(baseline,{...first,monoNs:baseline.monoNs},last),/clocks/);
  invalid(measure(baseline,{...first,wallMs:baseline.wallMs-1},last),/clocks/);
  const malformed = structuredClone(first);
  delete malformed.stages.list_checkout;
  invalid(measure(baseline,malformed,last),/missing fields/);
  const regressing = structuredClone(last);
  first.stages.list_tx = [0,0,0,1000,[0,2],0,[],0,[]];
  regressing.stages.list_tx = [0,0,0,2000,[0,1,1,1],0,[],0,[]];
  invalid(measure(baseline,first,regressing),/Regressing stage counters/);
  regressing.stages.list_tx = [0,0,0,800,[0,2],0,[],0,[]];
  invalid(measure(baseline,first,regressing),/Regressing stage counters/);
  regressing.stages.list_tx = [0,0,0,30000,[0,3],0,[],0,[]];
  invalid(measure(baseline,first,regressing),/inconsistent/);
  regressing.stages.list_tx = [0,0,0,1500,[0,2,0,1],0,[],0,[]];
  invalid(measure(baseline,first,regressing),/Invalid stage histogram bucket/);
});

test('per-second refusal stage evidence counts failed admission operations', () => {
  const baseline = frame(0,'A'), first = frame(1,'A'), last = frame(2,'A');
  baseline.stages.send_preparation = [0,0,0,0,[],500,[0,1],0,[]];
  first.stages.send_preparation = baseline.stages.send_preparation;
  last.stages.send_preparation = [0,0,0,500,[0,1],2000,[0,4],500,[0,1]];
  first.stages.list_admission = [0,0,0,500,[0,1],1000,[0,2],500,[0,1]];
  last.stages.list_admission = first.stages.list_admission;
  last.stages.signin_admission = [0,0,0,0,[],500,[0,1],0,[]];
  last.stages.send_checkout = [0,0,0,0,[],500,[0,1],0,[]];
  const result = stageTelemetry([baseline,first,last].map(wire),'A',diagnosticACommit,1100,3200);
  assert.equal(result.status,'valid');
  assert.deepEqual(stageRefusalIntervals(result.perSecond),[
    {from:1000,at:2000,byStage:{list_admission:2}},
    {from:2000,at:3000,byStage:{signin_admission:1,send_preparation:3}},
  ]);
});

test('stage streams report a late wakeup and accept its skipped tick', () => {
  const baseline = frame(0);
  const late = {...frame(1),monoNs:11.6e9,wallMs:3600};
  const afterSkip = {...frame(3),seq:2};
  const result = stageTelemetry([baseline,late,afterSkip].map(wire),'B',bCommit,1100,4200);
  assert.equal(result.status,'valid');
  assert.equal(result.maxSampleGapMs,2600);
  assert.equal(result.lateSamples,1);
  assert.deepEqual(result.perSecond.map(({tick,seq,skippedTicks}) => [tick,seq,skippedTicks]),[[1,1,0],[3,2,1]]);
  assert.equal(measure(baseline,{...frame(2),seq:1}).status,'valid');
});

test('stage streams reject a lost record even when timer ticks can be skipped', () => {
  assert.deepEqual(measure(frame(0),frame(2)),{
    status:'invalid',reason:'Noncontiguous stage snapshot sequence',
  });
});

test('invalid stage telemetry invalidates a completed cell and preserves earlier invalid reasons', () => {
  const stageResult = measure(frame(0),frame(2));
  assert.equal(stageResult.status,'invalid');
  const reason = stageResult.reason;
  assert.deepEqual(stageCellInvalidation({status:'complete'},bCommit,reason),{status:'invalid',reason});
  assert.deepEqual(stageCellInvalidation({status:'complete'},false,reason),{status:'invalid',reason});
  for (const status of ['invalid','setup-invalid'] as const) {
    assert.deepEqual(stageCellInvalidation({status,reason:'VU ceiling reached'},bCommit,reason),
      {status:'invalid',reason:`VU ceiling reached; ${reason}`});
  }
  for (const status of ['setup-failure','failed','not started'] as const) {
    assert.equal(stageCellInvalidation({status,reason:'Existing status reason'},bCommit,reason),undefined);
  }
  assert.equal(stageCellInvalidation({status:'complete'},undefined,reason),undefined);
  assert.equal(stageCellInvalidation({status:'complete'},bCommit,undefined),undefined);
});

test('raw stage artifacts preserve malformed hook lines and omit unrelated Docker logs', () => {
  const raw = ['2026-12-07T00:00:00.000000010Z '+wire(frame(0)),
    '2026-12-07T00:00:01.000000010Z POOL_STAGE_V1 snapshot contention at tick 1'];
  assert.deepEqual(rawStageLines(['unrelated debug',raw[0],'application info',raw[1],''].join('\n')),raw);
});

test('unhooked controls reject even malformed stage lines from before generator launch', async t => {
  const dir = mkdtempSync(join(tmpdir(),'pool-stage-control-test-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const log = join(dir,'fixture.log');
  writeFileSync(join(dir,'docker'), '#!/bin/sh\n[ "$#" -eq 3 ] || exit 1\n/bin/cat "$STAGE_TEST_LOG" >&2\n', {mode:0o700});
  const finish = () => diagnosticTelemetry(dir,'A',{PATH:dir,STAGE_TEST_LOG:log},diagnosticPlacement(),false)
    .finish({app:'test-app',launchAt:Date.parse('2026-12-07T00:01:00Z'),stdout:'',stderr:'',
      stepSeconds:60,duration:71,probe:'dedicated',earlyStop:true});
  writeFileSync(log,'2026-12-07T00:00:00Z unrelated app log\n');
  assert.equal((await finish()).stageHooks,undefined);
  for (const line of [wire(frame(0,'A')),'POOL_STAGE_V1 snapshot contention at tick 0']) {
    writeFileSync(log,`2026-12-07T00:00:00Z ${line}\n`);
    const result = await finish();
    assert.deepEqual(result.stageHooks,{status:'invalid',reason:'Unexpected stage telemetry in unhooked control'});
    assert.ok(result.failures.some(row => row.source==='Stage hooks'));
  }
});

test('A stage presence differs from B and overflow percentiles are open-ended', () => {
  const baseline = frame(0,'A'), last = frame(1,'A');
  last.stages.list_admission = [0,0,0,2**46+1,[37,1],0,[],0,[]];
  const result = stageTelemetry([wire(baseline),wire(last)],'A',diagnosticACommit,1100,2200);
  assert.equal(result.status,'valid');
  const admission = result.stages.list_admission;
  assert.equal(admission.status,'measured');
  assert.equal(admission.all.p99UpperNs,null);
  assert.equal(admission.all.overflowCount,1);
  assert.equal(result.stages.send_preparation.status,'not measured');
});
