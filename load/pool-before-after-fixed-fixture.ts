import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { condition } from './pool-before-after-analyze.ts';
import { bCommit } from './pool-before-after-args.ts';
import { poolArtifacts } from './pool-before-after-artifacts.ts';
import { generatorConfig, generatorMetadata } from './pool-before-after-config.ts';
import type { Batch, EvidenceRun } from './pool-before-after-evidence.ts';
import { cellName, fixedVersion, operationRates } from './pool-before-after-fixed-limits.ts';
import { batchSpecs, type BatchSpec } from './pool-before-after-mode.ts';
import { plan, settings, type Lane, type Row } from './pool-before-after-summary.ts';
import type { Operation, OperationMetrics } from './pool-before-after-whole-request.ts';

type Mode = BatchSpec['mode'];
export const lane = (rate:number,seconds:number):Lane => ({
  rate,seconds,attempted:rate*seconds,accepted:rate*seconds,rejected429:0,rejected503:0,otherErrors:0,
  clientTimeouts:0,transportErrors:0,droppedIterations:0,p95:10,p99:20,
});

export function batch(mode:Mode):Batch {
  const spec=batchSpecs[mode];
  const batchId=randomUUID();
  const {mark}=poolArtifacts(spec,batchId);
  return {
    aCommit:'a'.repeat(40),harnessCommit:'c'.repeat(40),harnessHashes:{'load/pool-before-after.ts':'d'.repeat(64)},
    batchId,version:fixedVersion,
    runs:spec.cells.map(cell=>{
      const steps=plan().map(({rate,seconds})=>{
        const operations=operationRates(cell.scenario,rate);
        return {rate,seconds,evidence:{complete:true,samples:60,maxSampleGapMs:1000,samplingErrors:0},
          ...Object.fromEntries(Object.entries(operations).map(([name,n])=>[name,lane(n,seconds)]))} as Row;
      });
      return {run:mark({...cell,scope:spec.scope,smoke:false,steps,reader:lane(2,generatorConfig().duration)}),
        metrics:{runId:randomUUID(),readerDrainDrops:0,steps:steps.map(row=>({
          rate:row.rate,operations:Object.fromEntries((Object.keys(operationRates(cell.scenario,row.rate)) as Operation[]).map(name=>{
            const l=row[name]!;
            return [name,{planned:l.attempted,started:l.attempted,dropped:0,wholeRequestMs:{count:l.accepted,p50:5,p95:10,p99:20}}];
          })),
        }))}};
    }),
  };
}

export function update(run:EvidenceRun, name:Operation, step=0) {
  const row=run.run.steps[step];
  const lane=row[name]!;
  const metrics=run.metrics.steps[step].operations[name] as OperationMetrics;
  return {row,lane,metrics,latency:metrics.wholeRequestMs,
    lose(n:number, reason:'rejected429'|'rejected503'|'otherErrors'|'clientTimeouts'|'transportErrors') {
      lane[reason]+=n;
      lane.accepted-=n;
      metrics.wholeRequestMs.count-=n;
      if (name==='reader') {
        run.run.reader[reason]+=n;
        run.run.reader.accepted-=n;
      }
      if (lane.accepted===0) {
        lane.p95=lane.p99=null;
        metrics.wholeRequestMs.p50=metrics.wholeRequestMs.p95=metrics.wholeRequestMs.p99=null;
      }
    },
    drop(n=1) {
      lane.attempted-=n;
      lane.accepted-=n;
      metrics.started=lane.attempted;
      metrics.dropped+=n;
      metrics.wholeRequestMs.count-=n;
      if (name==='reader') {
        run.run.reader.attempted-=n;
        run.run.reader.accepted-=n;
        run.run.reader.droppedIterations+=n;
        for (const row of run.run.steps) {
          row.reader.droppedIterations=run.run.reader.droppedIterations;
          row.evidence.complete=false;
        }
      } else lane.droppedIterations+=n;
    },
  };
}

export const write = (dir:string,file:string,value:unknown) => writeFileSync(join(dir,file),JSON.stringify(value));
export function writeBatch(dir:string,mode:Mode,data:Batch) {
  const spec:BatchSpec=batchSpecs[mode];
  const {tag,save,saveMetrics,summary}=poolArtifacts(spec,data.batchId);
  const {placement,scope}=spec;
  const flags={scope,smoke:false,rehearsal:false};
  const commits={A:data.aCommit,...(placement?{}:{B:bCommit})};
  mkdirSync(dir,{recursive:true});
  save(join(dir,'metadata.json'),{...flags,fixedLimits:tag,commits,harnessCommit:data.harnessCommit,harnessHashes:data.harnessHashes,
    machine:{platform:spec.platform},...(placement?{distribution:'ubuntu',placement}:{}),dirty:'',
    settings,generator:generatorMetadata(false),harnessCondition:condition});
  save(join(dir,'summary.json'),summary(scope,false,data.runs.map(row=>row.run),[],true,true));
  for (const {run,metrics} of data.runs) {
    const cell=cellName(run);
    const cellDir=join(dir,cell);
    mkdirSync(cellDir,{recursive:true});
    save(join(cellDir,'metadata.json'),{...flags,scenario:run.scenario,pair:run.pair,arm:run.arm,commit:commits[run.arm],harnessCondition:condition});
    save(join(cellDir,'seed-counts-before-load.json'),{condition,fixedLimits:tag,cell,expected:run.arm==='A',
      state:{captured_at:'2026-12-09T01:02:03Z',...(run.arm==='A'?{relpages:0,reltuples:-1,row_count:0,
        last_vacuum:null,last_autovacuum:null,last_analyze:null,last_autoanalyze:null}:{absent:true})}});
    save(join(cellDir,'results.json'),{...run,additionalLegacyDiagnostics:[]});
    saveMetrics(join(cellDir,'fixed-metrics.json'),cell,commits[run.arm],metrics);
    if (placement) {
      save(join(cellDir,'placement-start.json'),{expected:placement,problems:[]});
      save(join(cellDir,'placement.json'),{expected:placement,endProblems:[]});
    }
  }
}
