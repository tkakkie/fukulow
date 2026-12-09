import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bCommit } from './pool-before-after-args.ts';
import { condition } from './pool-before-after-analyze.ts';
import { generatorMetadata } from './pool-before-after-config.ts';
import { diagnosticPlacement } from './pool-before-after-diagnostic-placement.ts';
import { batch, writeBatch } from './pool-before-after-fixed-fixture.ts';
import { cellName, fixedScope } from './pool-before-after-fixed-limits.ts';
import { judgeAll, overall, scope, settings, timeoutNote } from './pool-before-after-summary.ts';

for (const mode of ['formal','fixed-limits'] as const) test(`${mode} writer preserves the original JSON bytes and fields`,t=>{
  const dir=mkdtempSync(join(tmpdir(),'pool-artifact-bytes-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const data=batch(mode);
  writeBatch(dir,mode,data);
  const fixed=mode==='fixed-limits';
  const expectedScope=fixed?fixedScope:scope;
  const flags={scope:expectedScope,smoke:false,rehearsal:false};
  const tag={version:2,mode,batchId:data.batchId};
  const commits={A:data.aCommit,...(fixed?{}:{B:bCommit})};
  const placement=diagnosticPlacement();
  const runs=data.runs.map(row=>row.run);
  const result=(file:string,original:object)=>assert.equal(readFileSync(join(dir,file),'utf8'),JSON.stringify(original,null,2),file);
  result('metadata.json',{...flags,fixedLimits:tag,commits,harnessCommit:data.harnessCommit,harnessHashes:data.harnessHashes,
    machine:{platform:fixed?'linux':'darwin'},...(fixed?{distribution:'ubuntu',placement}:{}),dirty:'',
    settings,generator:generatorMetadata(false),harnessCondition:condition});
  const judgement=judgeAll(runs,!fixed);
  result('summary.json',fixed?{scope:expectedScope,mode,smoke:false,rehearsal:false,runs,cleanupErrors:[],complete:true}:
    {scope:expectedScope,timeoutNote,poolAcquireTimeouts:'NOT EVALUATED',smoke:false,rehearsal:false,
      runs,judgement,overall:overall(judgement),cleanupErrors:[],complete:true});
  for (const {run,metrics} of data.runs) {
    const cell=cellName(run);
    assert.equal(Object.hasOwn(run,'rehearsal'),false);
    assert.equal(Object.hasOwn(run,'evidence'),false);
    assert.equal(Object.hasOwn(run,'fixedLimits'),false);
    result(`${cell}/metadata.json`,{...flags,scenario:run.scenario,pair:run.pair,arm:run.arm,commit:commits[run.arm],harnessCondition:condition});
    result(`${cell}/results.json`,{...run,additionalLegacyDiagnostics:[]});
    result(`${cell}/fixed-metrics.json`,{...tag,cell,commit:commits[run.arm],metrics});
    if (fixed) {
      result(`${cell}/placement-start.json`,{expected:placement,problems:[]});
      result(`${cell}/placement.json`,{expected:placement,endProblems:[]});
    }
  }
});
