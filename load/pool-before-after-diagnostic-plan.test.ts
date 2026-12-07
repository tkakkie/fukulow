import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parseArgs } from './pool-before-after-args.ts';
import { assertGeneratorVuCap, generatorConfig } from './pool-before-after-config.ts';
import { comparisonSequence, diagnosticACommit, diagnosticLabel, diagnosticNotes, diagnosticScope, diagnosticSequence,
  serverStageAMixedSequence, serverStageSequence, validateDiagnosticMatrix } from './pool-before-after-diagnostic-plan.ts';
import { plan, runProblems, type Lane, type Run } from './pool-before-after-summary.ts';

test('diagnostic CLI accepts the approved A and rejects mode combinations', () => {
  const args = ['--out','/tmp/diagnostic','--a-commit',diagnosticACommit,'--diagnostic'];
  assert.equal(parseArgs(args).mode,'diagnostic');
  for (const mode of ['--smoke','--rehearsal']) assert.throws(() => parseArgs([...args,mode]),/cannot be combined/);
  assert.throws(() => parseArgs(['--out','/tmp/diagnostic','--diagnostic']),/--a-commit is required/);
});

test('offline check validates options, the repeated order and the Ubuntu budget', () => {
  assert.deepEqual(parseArgs(['--check','--matrix','comparison']),{mode:'check',comparison:true});
  assert.throws(() => parseArgs(['--check','--legacy-placement','--cpu-sets','server=1;client=2']),/cannot be combined/);
  assert.throws(() => parseArgs(['--check','--out','/tmp/new']),/does not accept/);
  assert.throws(() => parseArgs(['--smoke','--out','/tmp/new','--legacy-placement']),/require --diagnostic/);
  const durations = comparisonSequence.map(cell => generatorConfig(false,cell.scenario==='mixed',cell.workload).duration);
  assert.equal(validateDiagnosticMatrix(comparisonSequence,durations,'comparison').totalSeconds,7296);
  assert.deepEqual(comparisonSequence.slice(0,4).map(cell => cell.workload),['signin','nosignin','nosignin','signin']);
  const allocations = comparisonSequence.slice(4).map(cell => cell.poolSplit);
  assert.deepEqual(allocations.slice(4),allocations.slice(0,4).reverse());
  assert.throws(() => validateDiagnosticMatrix([...comparisonSequence].reverse(),durations,'comparison'),/order/);
  assert.throws(() => validateDiagnosticMatrix(comparisonSequence,[...durations.slice(0,11),72],'comparison'),/duration/);
});

test('the one-attempt Ubuntu diagnostic schedules exactly four fresh cells in order', () => {
  assert.equal(diagnosticLabel,'DIAGNOSTIC / NOT EVIDENCE');
  assert.match(diagnosticScope,/#519.*Ubuntu.*956f91e1.*cac02bda/);
  assert.doesNotMatch(diagnosticScope,/Whole PR #388|Mac-relative only/);
  assert.deepEqual(diagnosticSequence.map(cell => [cell.id,cell.arm,cell.workload]),[
    ['mixed-B-signin','B','signin'],['mixed-B-nosignin','B','nosignin'],
    ['send-A-14-2-4','A','send'],['send-A-10-2-8','A','send'],
  ]);
  assert.equal(diagnosticNotes.attemptsPerCell,1);
  assert.equal(diagnosticNotes.automaticRerun,false);
  assert.match(diagnosticNotes.fourthCell,/unconditionally/);
  assert.deepEqual(plan(false,true),[plan()[0]]);
  assert.equal(diagnosticSequence[2].appEnvironment,undefined);
  assert.deepEqual(diagnosticSequence[2].poolSplit,[14,2,4]);
  assert.deepEqual(diagnosticSequence[3].poolSplit,[10,2,8]);
  assert.deepEqual(diagnosticSequence.slice(2).map(cell => cell.globalSendPermits),[4,8]);
  assert.deepEqual(diagnosticSequence[3].appEnvironment,{
    RUST_LOG:'fukulow=info',FUKULOW_DB_MAX_CONNECTIONS:'20',
    FUKULOW_DB_SEND_PREFLIGHT_CONNECTIONS:'2',FUKULOW_DB_SEND_CONNECTIONS:'8',
  });
});

test('diagnostic probes fit the existing VU cap without reallocating planned lanes', () => {
  const withSignin = generatorConfig(false,true,'signin');
  const withoutSignin = generatorConfig(false,true,'nosignin');
  const send = generatorConfig(false,false,'send');
  const names = ['step_1_send','step_1_reads','step_1_signin','reader'];
  assert.deepEqual(names.map(name => withSignin.scenarios[name].maxVUs),[1414,2827,113,22]);
  assert.deepEqual(names.map(name => withSignin.scenarios[name].rate),[250,500,20,2]);
  for (const name of ['step_1_send','step_1_reads','reader']) {
    assert.deepEqual(withoutSignin.scenarios[name],withSignin.scenarios[name]);
  }
  assert.equal(withoutSignin.scenarios.step_1_signin,undefined);
  assert.equal(withSignin.probe,'reader');
  assert.equal(withSignin.scenarios.diagnostic_probe,undefined);
  assert.equal(send.scenarios.step_1_send.maxVUs,2750);
  for (const config of [withSignin,withoutSignin,send]) {
    assert.equal(config.duration,71);
    assert.equal(config.scenarios.step_1_send.duration,'60s');
    assert.equal(config.scenarios.step_1_send.gracefulStop,'11s');
    assert.equal(config.scenarios.reader.duration,'71s');
    assert.doesNotThrow(() => assertGeneratorVuCap(config.scenarios,'diagnostic'));
  }
  for (const config of [withoutSignin,send]) {
    const probe = config.scenarios.diagnostic_probe;
    assert.deepEqual([probe.rate,probe.duration,probe.maxVUs,probe.preAllocatedVUs,probe.gracefulStop],[1,'71s',1,1,'0s']);
  }
  assert.throws(() => assertGeneratorVuCap({
    ...withSignin.scenarios,diagnostic_probe:withoutSignin.scenarios.diagnostic_probe,
  },'full mixed with dedicated probe'),/4377 > 4376/);
});

test('diagnostic validity checks primary samples and planned lanes in the single step', () => {
  function lane(rate:number,seconds:number):Lane {
    return {rate,seconds,attempted:rate*seconds,accepted:rate*seconds,rejected429:0,rejected503:0,
      otherErrors:0,clientTimeouts:0,transportErrors:0,droppedIterations:0,p95:2,p99:3};
  }
  const run:Run = {scope:diagnosticScope,arm:'B',scenario:'mixed',pair:2,smoke:false,reader:lane(2,71),
    steps:[{rate:250,seconds:60,send:lane(250,60),reads:lane(500,60),reader:lane(2,60),
      evidence:{complete:true,samples:60,maxSampleGapMs:1000,samplingErrors:0}}]};
  assert.deepEqual(runProblems(run,{signin:false,duration:71}),[]);
  assert.deepEqual(runProblems(run,{signin:true,duration:71}),['250/s: settings mismatch']);
  run.steps[0].evidence.samples=0;
  assert.deepEqual(runProblems(run,{signin:false,duration:71}),['250/s: missing resource/run evidence']);
});

test('server stages require explicit diagnostic opt-in and preserve default formal arguments', () => {
  const args = ['--out','/tmp/diagnostic','--a-commit',diagnosticACommit];
  assert.deepEqual(parseArgs(args),{mode:'formal',out:'/tmp/diagnostic',aCommit:diagnosticACommit});
  for (const mode of [[],['--rehearsal'],['--smoke'],['--check']]) {
    assert.throws(() => parseArgs([...args,...mode,'--stage-hooks']),/requires --diagnostic/);
  }
  assert.throws(() => parseArgs([...args,'--diagnostic','--matrix','server-stages']),/requires explicit/);
  assert.throws(() => parseArgs([...args,'--diagnostic','--stage-hooks','--stage-hooks']),/Duplicate/);
  assert.deepEqual(parseArgs(['--check','--matrix','server-stages']),{mode:'check',serverStages:true});
  assert.deepEqual(parseArgs([...args,'--diagnostic','--matrix','server-stages','--stage-hooks']),
    {mode:'diagnostic',out:'/tmp/diagnostic',aCommit:diagnosticACommit,serverStages:true,stageHooks:true});
});

test('server-stage matrix mirrors hooked B mixed and default-pool A send-only controls', () => {
  const durations = serverStageSequence.map(cell=>generatorConfig(false,cell.scenario==='mixed',cell.workload).duration);
  assert.equal(validateDiagnosticMatrix(serverStageSequence,durations,'server-stages').totalSeconds,6164);
  assert.deepEqual(serverStageSequence.map(cell=>[cell.arm,cell.workload,cell.stageHooks]),[
    ['A','send',false],['A','send',true],['A','send',true],['A','send',false],
    ['B','signin',true],['B','nosignin',true],['B','nosignin',true],['B','signin',true],
  ]);
  assert.deepEqual(serverStageSequence.slice(0,4).map(cell=>cell.poolSplit),Array(4).fill([14,2,4]));
  assert.ok(serverStageSequence.every(cell=>cell.appEnvironment===undefined));
  const invalid = [{...serverStageSequence[0],scenario:'mixed' as const},...serverStageSequence.slice(1)];
  assert.throws(() => validateDiagnosticMatrix(invalid,durations,'server-stages'),/Unexpected diagnostic workload/);
  assert.throws(() => validateDiagnosticMatrix([...serverStageSequence].reverse(),durations,'server-stages'),/mirrored/);
});

test('legacy server-stages plan stays byte-for-byte identical', () => {
  const cells = serverStageSequence.map(cell => ({...cell,generator:generatorConfig(false,cell.scenario==='mixed',cell.workload)}));
  const timeBudget = validateDiagnosticMatrix(serverStageSequence,cells.map(cell => cell.generator.duration),'server-stages');
  const digest = createHash('sha256').update(JSON.stringify({timeBudget,cells})).digest('hex');
  assert.equal(digest,'390338cd5dcd8f593b9230ad191f2c91905e88d6f52829b1d8b548fcc9cf5d05');
});

test('A mixed stages reuse the B mixed lanes in the same order with the default A pools', () => {
  const cells = serverStageAMixedSequence;
  const config = (cell: typeof cells[number]) => generatorConfig(false,cell.scenario==='mixed',cell.workload);
  const durations = cells.map(cell => config(cell).duration);
  assert.deepEqual(cells.map(cell => cell.id),[
    'stage-mixed-A-signin-1','stage-mixed-A-nosignin-2','stage-mixed-A-nosignin-3','stage-mixed-A-signin-4',
  ]);
  assert.deepEqual(cells.map(cell => cell.workload),['signin','nosignin','nosignin','signin']);
  assert.deepEqual(cells.map(cell => config(cell)),serverStageSequence.filter(cell => cell.arm==='B').map(config));
  for (const [index,cell] of cells.entries()) {
    assert.deepEqual([cell.arm,cell.scenario,cell.pair,cell.stageHooks,cell.poolSplit,cell.globalSendPermits,cell.appEnvironment],
      ['A','mixed',index+1,true,[14,2,4],4,undefined]);
  }
  const matrix = 'server-stages-a-mixed';
  assert.equal(validateDiagnosticMatrix(cells,durations,matrix).totalSeconds,5032);
  assert.throws(() => validateDiagnosticMatrix([...cells].reverse(),durations,matrix),/mirrored/);
  assert.throws(() => validateDiagnosticMatrix([{...cells[0],stageHooks:false},...cells.slice(1)],durations,matrix),/mirrored/);
  assert.throws(() => validateDiagnosticMatrix([{...cells[0],arm:'B'},...cells.slice(1)],durations,matrix),/workload/);
});
