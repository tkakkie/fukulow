import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { legacyCondition } from './pool-before-after-analyze.ts';
import { poolArtifacts } from './pool-before-after-artifacts.ts';
import { batch, update, write, writeBatch } from './pool-before-after-fixed-fixture.ts';
import { cellName } from './pool-before-after-fixed-limits.ts';
import { batchSpecs } from './pool-before-after-mode.ts';
import { checkRehearsal, finishRehearsal } from './pool-before-after-rehearsal.ts';
import { settings } from './pool-before-after-summary.ts';

const modes=['rehearsal','fixed-limits-rehearsal'] as const;
const read=(dir:string,file:string)=>JSON.parse(readFileSync(join(dir,file),'utf8'));

function fixture(t:TestContext,mode:typeof modes[number]='rehearsal') {
  const dir=mkdtempSync(join(tmpdir(),'pool-rehearsal-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const spec=batchSpecs[mode],data=batch(mode);
  const writer=poolArtifacts(spec,data.batchId);
  const rewrite=()=>writeBatch(dir,mode,data);
  rewrite();
  const edit=(file:string,change:(value:Record<string,any>)=>void)=>{
    const value=read(dir,file);
    change(value);
    write(dir,file,value);
  };
  return {dir,spec,data,writer,rewrite,edit,check:()=>checkRehearsal(dir,spec)};
}

for (const mode of modes) test(`${mode} reads back the marked files and reports all cells and steps`,t=>{
  const {dir,spec,data,writer}=fixture(t,mode);
  const summary=writer.summary(spec.scope,false,data.runs.map(row=>row.run),[],true,true);
  assert.equal(finishRehearsal(dir,spec,summary,writer.save),true);
  const report=read(dir,'rehearsal-checks.json');
  assert.deepEqual(report,{
    clean:true,problems:[],cells:spec.cells.map(cell=>({cell:cellName(cell),problems:[],
      steps:settings.rates.map(rate=>({rate,problems:[],loadNotGenerated:[]}))})),
    rehearsal:true,evidence:false,fixedLimits:writer.tag,
  });
  const onDisk=read(dir,'summary.json');
  assert.equal(onDisk.rehearsalClean,true);
  assert.equal(Object.hasOwn(onDisk,'checks'),mode==='rehearsal');
  assert.equal(Object.hasOwn(onDisk,'forecast'),mode==='rehearsal');
  for (const file of ['metadata.json','summary.json',...spec.cells.flatMap(cell=>
    ['metadata.json','results.json','fixed-metrics.json','seed-counts-before-load.json'].map(file=>`${cellName(cell)}/${file}`))]) {
    const artifact=read(dir,file);
    assert.equal(artifact.rehearsal,true,file);
    assert.equal(artifact.evidence,false,file);
    assert.equal((artifact.fixedLimits??artifact).mode,mode,file);
    assert.equal((artifact.fixedLimits??artifact).batchId,data.batchId,file);
  }
});

for (const mode of modes) test(`${mode} reports a valid load-generation shortfall without failing`,t=>{
  const f=fixture(t,mode);
  const {row,lane,metrics}=update(f.data.runs[0],'send');
  const {drop}=update(f.data.runs[0],'reader',1);
  drop();
  lane.attempted-=1000;
  lane.accepted-=1000;
  metrics.started=lane.attempted;
  metrics.wholeRequestMs.count=lane.accepted;
  f.rewrite();
  const report=f.check();
  assert.equal(report.clean,true);
  assert.deepEqual(report.cells[0].steps[0],{rate:row.rate,problems:[],loadNotGenerated:['send']});
  assert.deepEqual(report.cells[0].steps[1].loadNotGenerated,['reader']);
});

for (const mode of modes) test(`${mode} refuses a legacy fixture rehearsal`,t=>{
  const f=fixture(t,mode);
  f.edit('metadata.json',m=>{m.fixedLimits.version=1;m.harnessCondition=legacyCondition;});
  assert.equal(f.check().clean,false);
  assert.match(f.check().problems.join(),/Expected a complete, unpatched/);
});

test('the rehearsal checks see the written summary after cleanup',t=>{
  const {dir,spec,data,writer}=fixture(t);
  const summary=writer.summary(spec.scope,false,data.runs.map(row=>row.run),['Compose cleanup failed'],false,true);
  assert.equal(finishRehearsal(dir,spec,summary,writer.save),false);
  assert.deepEqual(read(dir,'summary.json').cleanupErrors,['Compose cleanup failed']);
  assert.equal(read(dir,'summary.json').rehearsalClean,false);
  assert.match(read(dir,'rehearsal-checks.json').problems.join(),/Expected a complete/);
});

test('a problem in the existing Mac rehearsal checks also makes it unclean',t=>{
  const {dir,spec,data,writer}=fixture(t);
  const summary=writer.summary(spec.scope,false,data.runs.map(row=>row.run),[],true,true);
  const checks=[{problems:['250/s: missing step evidence']}];
  assert.equal(finishRehearsal(dir,spec,{...summary,checks},writer.save),false);
  assert.equal(read(dir,'rehearsal-checks.json').clean,true);
  assert.equal(read(dir,'summary.json').rehearsalClean,false);
});

for (const [file,change,problem] of [
  ['metadata.json',m=>{m.machine.platform='linux';},/Wrong measurement host/],
  ['metadata.json',m=>{m.harnessHashes={};},/commit provenance/],
  ['metadata.json',m=>{m.generator.send.step_1_send.rate++;},/generator plan/],
  ['summary.json',m=>{m.runs.pop();},/Missing or extra runs/],
] as const satisfies readonly [string,(m:Record<string,any>)=>void,RegExp][]) {
  test(`rehearsal rejects inconsistent ${file} evidence (${problem.source})`,t=>{
    const f=fixture(t);
    f.edit(file,change);
    const report=f.check();
    assert.equal(report.clean,false);
    assert.match(report.problems.join(),problem);
  });
}

test('rehearsal reports unreadable files and multiple bad cells in formal read order',t=>{
  const f=fixture(t);
  const malformed='send-1-B/fixed-metrics.json',missing='send-1-A/metadata.json';
  writeFileSync(join(f.dir,malformed),'{garbage');
  rmSync(join(f.dir,missing));
  f.edit('mixed-1-A/results.json',m=>{m.steps[0].send.p95=7;});
  const report=f.check();
  assert.equal(report.clean,false);
  assert.deepEqual(report.cells.map(cell=>cell.problems),[
    [`Missing or unreadable ${malformed}`],[`Missing or unreadable ${missing}`],[],
    ['mixed-1-A: missing or conflicting run identity or results'],
  ]);
  assert.ok(report.cells[2].steps.length);
  mkdirSync(join(f.dir,'send-2-A'));
  assert.match(f.check().problems.join(),/Missing or extra run directories/);
  rmSync(join(f.dir,'metadata.json'));
  assert.deepEqual(f.check().problems,['Missing or unreadable metadata.json']);
});

test('rehearsal rejects broken metrics identity and step order before checking step counts',t=>{
  const f=fixture(t);
  const file='send-1-A/fixed-metrics.json';
  f.edit(file,m=>{m.batchId='other batch';});
  assert.match(f.check().cells[1].problems.join(),/metrics identity/);
  f.rewrite();
  f.edit(file,m=>{m.metrics.runId=f.data.runs[0].metrics.runId;});
  assert.match(f.check().cells[1].problems.join(),/duplicate metrics identity/);
  f.rewrite();
  f.edit(file,m=>{m.metrics.steps.reverse();});
  const report=f.check();
  assert.equal(report.clean,false);
  assert.match(report.cells[1].problems.join(),/out-of-order steps/);
});

for (const [label,change,problem] of [
  ['resource samples',({run})=>{run.steps[0].evidence.samples=0;},/resource evidence/],
  ['continuous reader',({run})=>{run.reader.attempted--;},/continuous reader evidence/],
  ['reader drop attribution',({metrics})=>{metrics.steps[0].operations.reader!.dropped++;},/drop attribution/],
  ['send counts',({run})=>{run.steps[0].send.accepted--;},/send: missing or invalid counts/],
  ['whole-request latency',({metrics})=>{metrics.steps[0].operations.send!.wholeRequestMs.count--;},/send: missing or invalid counts or latency/],
] as const satisfies readonly [string,(row:ReturnType<typeof batch>['runs'][number])=>void,RegExp][]) {
  test(`rehearsal rejects inconsistent ${label} with otherwise matching cell files`,t=>{
    const f=fixture(t);
    change(f.data.runs[0]);
    f.rewrite();
    const report=f.check();
    assert.equal(report.clean,false);
    assert.deepEqual(report.cells[0].problems,[]);
    assert.match(report.cells[0].steps[0].problems.join(),problem);
  });
}

test('Ubuntu rehearsal rejects wrong distribution, placement plan and either missing or failed placement readback',t=>{
  const f=fixture(t,'fixed-limits-rehearsal');
  f.edit('metadata.json',m=>{m.distribution='debian';});
  assert.deepEqual(f.check().problems,['Wrong measurement host']);
  f.rewrite();
  f.edit('metadata.json',m=>{m.placement.app=[0];});
  assert.deepEqual(f.check().problems,['Wrong measurement host']);
  f.rewrite();
  f.edit('send-1-A/placement-start.json',m=>{m.problems=['wrong CPU set'];});
  assert.match(f.check().cells[0].problems.join(),/failed placement readback/);
  f.rewrite();
  rmSync(join(f.dir,'send-1-A/placement.json'));
  const report=f.check();
  assert.equal(report.clean,false);
  assert.match(report.cells[0].problems.join(),/Missing or unreadable.*placement.json/);
});
