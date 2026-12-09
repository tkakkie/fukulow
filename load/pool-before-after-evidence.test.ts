import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { legacyCondition } from './pool-before-after-analyze.ts';
import { readBatch } from './pool-before-after-evidence.ts';
import { batch, write, writeBatch } from './pool-before-after-fixed-fixture.ts';
import { cellName, fixedVersion } from './pool-before-after-fixed-limits.ts';
import { batchSpecs } from './pool-before-after-mode.ts';
import { verdictFromDirectories } from './pool-before-after-verdict.ts';

function directories(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'pool-verdict-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const mac=join(root,'mac'),ubuntu=join(root,'ubuntu');
  const part1=batch('formal'),part2=batch('fixed-limits');
  writeBatch(mac,'formal',part1);
  writeBatch(ubuntu,'fixed-limits',part2);
  return {mac,ubuntu,part1,part2,judge:()=>verdictFromDirectories(mac,ubuntu)};
}

function edit(dir:string,file:string,fn:(obj:Record<string,any>)=>void) {
  const value=JSON.parse(readFileSync(join(dir,file),'utf8'));
  fn(value);
  write(dir,file,value);
}

test('reads exactly the registered comparison pairs and three A-only two-scenario repetitions',t=>{
  const d=directories(t);
  const result=d.judge();
  assert.equal(result.status,'PASS',result.errors.join(', '));
  assert.equal(result.steps.length,8);
});

function useLegacyFixture(dir:string,mode:'formal'|'fixed-limits') {
  edit(dir,'metadata.json',m=>{m.fixedLimits.version=1;m.harnessCondition=legacyCondition;});
  for (const cell of batchSpecs[mode].cells.map(cellName)) {
    edit(dir,`${cell}/fixed-metrics.json`,m=>{m.version=1;});
    edit(dir,`${cell}/metadata.json`,m=>{m.harnessCondition=legacyCondition;});
    rmSync(join(dir,cell,'seed-counts-before-load.json'));
  }
}

test('preserves the verdict for two legacy batches and rejects mixing fixture versions',t=>{
  const d=directories(t);
  const expected=d.judge();
  useLegacyFixture(d.mac,'formal');
  assert.deepEqual(d.judge().errors,['Fixture version mismatch']);
  useLegacyFixture(d.ubuntu,'fixed-limits');
  assert.deepEqual(d.judge(),expected);
});

test('current batches require the pre-load capture for the same cell batch',t=>{
  const d=directories(t);
  const file='send-1-A/seed-counts-before-load.json';
  edit(d.mac,file,m=>{m.state.reltuples=0;});
  assert.match(d.judge().errors.join(),/conflicting message_append_counts fixture evidence/);
  writeBatch(d.mac,'formal',d.part1);
  edit(d.mac,file,m=>{m.fixedLimits.batchId=d.part2.batchId;});
  assert.match(d.judge().errors.join(),/conflicting message_append_counts fixture evidence/);
  writeBatch(d.mac,'formal',d.part1);
  edit(d.mac,file,m=>{m.cell='mixed-1-A';});
  assert.match(d.judge().errors.join(),/conflicting message_append_counts fixture evidence/);
  rmSync(join(d.mac,file));
  assert.match(d.judge().errors.join(),/Missing or unreadable .*seed-counts-before-load.json/);
});

test('current formal batches require a false append counter expectation for arm B',t=>{
  const {mac}=directories(t);
  const state=JSON.parse(readFileSync(join(mac,'send-1-A/seed-counts-before-load.json'),'utf8')).state;
  edit(mac,'send-1-B/seed-counts-before-load.json',m=>{m.expected=true;m.state=state;});
  assert.throws(()=>readBatch(mac,batchSpecs.formal),/send-1-B: .*conflicting message_append_counts fixture evidence/);
});

for (const [mode,position] of [['formal','mac'],['fixed-limits','ubuntu']] as const) {
  test(`current ${mode} batches require a consistent arm A append counter expectation`,t=>{
    const dir=directories(t)[position];
    const spec=batchSpecs[mode];
    const markAbsent=(cell:string)=>edit(dir,`${cell}/seed-counts-before-load.json`,m=>{
      m.expected=false;
      m.state={captured_at:m.state.captured_at,absent:true};
    });
    markAbsent('mixed-1-A');
    assert.throws(()=>readBatch(dir,spec),/mixed-1-A: .*conflicting message_append_counts fixture evidence/);
    for (const cell of spec.cells.filter(cell=>cell.arm==='A')) markAbsent(cellName(cell));
    assert.equal(readBatch(dir,spec).runs.length,spec.cells.length);
  });
}

for (const mode of ['diagnostic','rehearsal','smoke'] as const) test(`rejects ${mode} provenance even with a full set of results`,t=>{
  const d=directories(t);
  edit(d.mac,'metadata.json',m=>{m.fixedLimits.mode=mode;});
  assert.equal(d.judge().status,'NOT EVALUATED');
});

for (const flag of ['stageHooks','stagePatch','stagePatches'] as const) test(`rejects evidence marked with ${flag}`,t=>{
  const d=directories(t);
  edit(d.mac,'mixed-1-A/metadata.json',m=>{m[flag]=true;});
  assert.equal(d.judge().status,'NOT EVALUATED');
});

for (const [label,file,mutate] of [
  ['an incomplete batch','summary.json',(m:Record<string,any>)=>{m.complete=false;}],
  ['a cleanup error','summary.json',(m:Record<string,any>)=>{m.cleanupErrors=['compose'];}],
  ['a smoke flag','summary.json',(m:Record<string,any>)=>{m.smoke=true;}],
  ['a rehearsal flag','summary.json',(m:Record<string,any>)=>{m.rehearsal=true;}],
  ['a non-evidence flag','summary.json',(m:Record<string,any>)=>{m.evidence=false;}],
  ['fewer than three pairs','summary.json',(m:Record<string,any>)=>{m.runs.pop();}],
  ['a repeated pair','summary.json',(m:Record<string,any>)=>{m.runs.push(...m.runs.slice(0,2));}],
  ['a repeated arm','summary.json',(m:Record<string,any>)=>{m.runs[1]=m.runs[0];}],
  ['a replaced B commit','metadata.json',(m:Record<string,any>)=>{m.commits.B='b'.repeat(40);}],
  ['a dirty harness','metadata.json',(m:Record<string,any>)=>{m.dirty=' M load/pool-before-after.ts';}],
  ['a Linux comparison','metadata.json',(m:Record<string,any>)=>{m.machine.platform='linux';}],
  ['a different step duration','metadata.json',(m:Record<string,any>)=>{m.settings.seconds=59;}],
  ['a different generator plan','metadata.json',(m:Record<string,any>)=>{m.generator.send.step_1_send.rate=249;}],
  ['an old result with no mode evidence','metadata.json',(m:Record<string,any>)=>{delete m.fixedLimits;}],
  ['metrics from another batch','send-1-A/fixed-metrics.json',(m:Record<string,any>)=>{m.batchId='invalid';}],
  ['metrics from another cell','send-1-A/fixed-metrics.json',(m:Record<string,any>)=>{m.cell='send-2-A';}],
  ['metrics from another commit','send-1-A/fixed-metrics.json',(m:Record<string,any>)=>{m.commit='e'.repeat(40);}],
  ['a duplicate metrics step','send-1-A/fixed-metrics.json',(m:Record<string,any>)=>{m.metrics.steps[1]=m.metrics.steps[0];}],
  ['a missing metrics step','send-1-A/fixed-metrics.json',(m:Record<string,any>)=>{m.metrics.steps.pop();}],
  ['results that disagree with summary','send-1-A/results.json',(m:Record<string,any>)=>{m.steps[0].send.p95=7;}],
] as const) test(`rejects ${label}`,t=>{
  const d=directories(t);
  edit(d.mac,file,mutate);
  const result=d.judge();
  assert.equal(result.status,'NOT EVALUATED');
  assert.equal(result.mixed250.status,'NOT EVALUATED');
  assert.equal(result.steps.length,0);
});

for (const [label,file,mutate] of [
  ['a partial A-only repetition','summary.json',(m:Record<string,any>)=>{m.runs.pop();}],
  ['a repeated Part 2 run','summary.json',(m:Record<string,any>)=>{m.runs.push(m.runs[0]);}],
  ['a B run in Part 2','summary.json',(m:Record<string,any>)=>{m.runs[0].arm='B';}],
  ['a non-Ubuntu host','metadata.json',(m:Record<string,any>)=>{m.distribution='debian';}],
  ['a Mac fixed-limits run','metadata.json',(m:Record<string,any>)=>{m.machine.platform='darwin';}],
  ['a failed placement check','send-1-A/placement.json',(m:Record<string,any>)=>{m.endProblems=['bad cpuset'];}],
] as const) test(`rejects ${label}`,t=>{
  const d=directories(t);
  edit(d.ubuntu,file,mutate);
  assert.equal(d.judge().status,'NOT EVALUATED');
});

test('rejects a copied metrics identity within a batch or across batches',t=>{
  const d=directories(t);
  edit(d.ubuntu,'send-1-A/fixed-metrics.json',m=>{m.metrics.runId=d.part1.runs[0].metrics.runId;});
  assert.match(d.judge().errors.join(),/Repeated evidence/);
  edit(d.ubuntu,'send-1-A/fixed-metrics.json',m=>{m.metrics.runId=d.part2.runs[1].metrics.runId;});
  assert.match(d.judge().errors.join(),/duplicate metrics identity/);
});

test('rejects reused batch identity even with different run identities',t=>{
  const d=directories(t);
  d.part2.batchId=d.part1.batchId;
  writeBatch(d.ubuntu,'fixed-limits',d.part2);
  assert.deepEqual(d.judge().errors,['Repeated evidence across the two parts']);
});

for (const [field,reason] of [
  ['aCommit','A commit mismatch'],['harnessCommit','Harness commit or source hash mismatch'],
] as const) test(`rejects a mismatch in ${field}`,t=>{
  const d=directories(t);
  d.part2[field]='f'.repeat(40);
  writeBatch(d.ubuntu,'fixed-limits',d.part2);
  assert.deepEqual(d.judge().errors,[reason]);
});
test('rejects source hash mismatch even when commit IDs agree',t=>{
  const d=directories(t);
  d.part2.harnessHashes['load/pool-before-after.ts']='e'.repeat(64);
  writeBatch(d.ubuntu,'fixed-limits',d.part2);
  assert.deepEqual(d.judge().errors,['Harness commit or source hash mismatch']);
});

test('rejects a missing, malformed or extra run artifact',t=>{
  const d=directories(t);
  rmSync(join(d.ubuntu,'send-1-A','fixed-metrics.json'));
  assert.match(d.judge().errors.join(),/Missing or unreadable/);
  writeFileSync(join(d.ubuntu,'send-1-A','fixed-metrics.json'),'{garbage');
  assert.match(d.judge().errors.join(),/Missing or unreadable/);
  mkdirSync(join(d.ubuntu,'send-4-A'));
  assert.match(d.judge().errors.join(),/Missing or extra run directories/);
});

test('both rehearsal directories are refused in either verdict position',t=>{
  const d=directories(t);
  for (const mode of ['rehearsal','fixed-limits-rehearsal'] as const) {
    const dir=join(d.mac,'..',mode);
    writeBatch(dir,mode,batch(mode));
    assert.throws(()=>readBatch(dir,batchSpecs.formal),/Expected a complete, unpatched formal batch/);
    assert.throws(()=>readBatch(dir,batchSpecs['fixed-limits']),/Expected a complete, unpatched fixed-limits batch/);
    for (const [left,right,part] of [[dir,d.ubuntu,1],[d.mac,dir,2]] as const) {
      const verdict=verdictFromDirectories(left,right);
      assert.equal(verdict.status,'NOT EVALUATED');
      assert.equal(verdict.steps.length,0);
      assert.match(verdict.errors.join(),new RegExp(`^Part ${part}:`));
    }
  }
});

for (const [position,mode,rehearsal] of [
  ['mac','formal','rehearsal'],['ubuntu','fixed-limits','fixed-limits-rehearsal'],
] as const) {
  test(`${mode} rejects each rehearsal marker on its own in the root batch`,t=>{
    const d=directories(t);
    const data=position==='mac'?d.part1:d.part2;
    for (const [file,marker] of [
      ['metadata.json','tag'],['metadata.json','rehearsal'],['metadata.json','evidence'],
      ['summary.json','tag'],['summary.json','rehearsal'],['summary.json','evidence'],
    ] as const) {
      writeBatch(d[position],mode,data);
      edit(d[position],file,m=>{
        if (marker==='tag') m.fixedLimits={version:fixedVersion,mode:rehearsal,batchId:data.batchId};
        else m[marker]=marker==='rehearsal';
      });
      if (marker==='tag') {
        const reason=file==='metadata.json' ? /Expected a complete, unpatched/ : /Missing or conflicting summary tag/;
        assert.throws(()=>readBatch(d[position],batchSpecs[mode]),reason);
      }
      assert.equal(d.judge().status,'NOT EVALUATED',`${file} ${marker}`);
    }
  });

  test(`${mode} rejects rehearsal cells with any marker removed and with only one marker left`,t=>{
    const d=directories(t);
    const data=position==='mac'?d.part1:d.part2;
    const dir=join(d.mac,'..',rehearsal);
    writeBatch(dir,rehearsal,batch(rehearsal));
    const cell='send-1-A';
    for (const file of ['metadata.json','results.json','fixed-metrics.json','seed-counts-before-load.json',
      ...(position==='ubuntu'?['placement-start.json','placement.json']:[])]) {
      const path=`${cell}/${file}`;
      const rehearsalCell=JSON.parse(readFileSync(join(dir,path),'utf8'));
      const markers=['rehearsal','evidence','tag'];
      for (const marker of markers) for (const keep of [[marker],markers.filter(m=>m!==marker)]) {
        writeBatch(d[position],mode,data);
        const mixed={...rehearsalCell};
        if (!keep.includes('rehearsal')) delete mixed.rehearsal;
        if (!keep.includes('evidence')) delete mixed.evidence;
        if (file==='fixed-metrics.json') {
          mixed.batchId=data.batchId;
          if (!keep.includes('tag')) mixed.mode=mode;
        } else if (file==='seed-counts-before-load.json') {
          mixed.fixedLimits={...mixed.fixedLimits,batchId:data.batchId,mode:keep.includes('tag')?rehearsal:mode};
        } else if (keep.includes('tag')) mixed.fixedLimits={...mixed.fixedLimits,batchId:data.batchId};
        else delete mixed.fixedLimits;
        write(d[position],path,mixed);
        assert.throws(()=>readBatch(d[position],batchSpecs[mode]),new RegExp(cell),`${file} ${keep}`);
        assert.equal(d.judge().status,'NOT EVALUATED',`${file} ${keep}`);
      }
    }
  });
}
