import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { condition } from './pool-before-after-analyze.ts';
import { bCommit } from './pool-before-after-args.ts';
import { generatorConfig, generatorMetadata } from './pool-before-after-config.ts';
import { diagnosticPlacement } from './pool-before-after-diagnostic-placement.ts';
import type { Batch, EvidenceRun } from './pool-before-after-evidence.ts';
import { cellName, fixedScope, fixedSequence, fixedVersion, operationRates } from './pool-before-after-fixed-limits.ts';
import { plan, scope, sequence, settings, type Lane, type Row } from './pool-before-after-summary.ts';
import type { Operation, OperationMetrics } from './pool-before-after-whole-request.ts';

type Mode = 'formal' | 'fixed-limits';
export const lane = (rate:number,seconds:number):Lane => ({
  rate,seconds,attempted:rate*seconds,accepted:rate*seconds,rejected429:0,rejected503:0,otherErrors:0,
  clientTimeouts:0,transportErrors:0,droppedIterations:0,p95:10,p99:20,
});

export function batch(mode:Mode):Batch {
  const fixed=mode==='fixed-limits';
  return {
    aCommit:'a'.repeat(40),harnessCommit:'c'.repeat(40),harnessHashes:{'load/pool-before-after.ts':'d'.repeat(64)},
    batchId:randomUUID(),
    runs:(fixed?fixedSequence():sequence('formal')).map(cell=>{
      const steps=plan().map(({rate,seconds})=>{
        const operations=operationRates(cell.scenario,rate);
        return {rate,seconds,evidence:{complete:true,samples:60,maxSampleGapMs:1000,samplingErrors:0},
          ...Object.fromEntries(Object.entries(operations).map(([name,n])=>[name,lane(n,seconds)]))} as Row;
      });
      return {run:{...cell,scope:fixed?fixedScope:scope,smoke:false,steps,reader:lane(2,generatorConfig().duration)},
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
  const fixed=mode==='fixed-limits';
  const scope=fixed?fixedScope:data.runs[0].run.scope;
  const tag={version:fixedVersion,mode,batchId:data.batchId};
  const placement=diagnosticPlacement();
  const flags={scope,smoke:false,rehearsal:false};
  const commits={A:data.aCommit,...(fixed?{}:{B:bCommit})};
  mkdirSync(dir,{recursive:true});
  write(dir,'metadata.json',{...flags,fixedLimits:tag,commits,harnessCommit:data.harnessCommit,harnessHashes:data.harnessHashes,
    machine:{platform:fixed?'linux':'darwin'},...(fixed?{distribution:'ubuntu',placement}:{}),dirty:'',
    settings,generator:generatorMetadata(false),harnessCondition:condition});
  write(dir,'summary.json',{...flags,...(fixed?{mode}:{}),complete:true,cleanupErrors:[],runs:data.runs.map(row=>row.run)});
  for (const {run,metrics} of data.runs) {
    const cell=cellName(run);
    const cellDir=join(dir,cell);
    mkdirSync(cellDir,{recursive:true});
    write(cellDir,'metadata.json',{...flags,scenario:run.scenario,pair:run.pair,arm:run.arm,commit:commits[run.arm]});
    write(cellDir,'results.json',{...run,additionalLegacyDiagnostics:[]});
    write(cellDir,'fixed-metrics.json',{...tag,cell,commit:commits[run.arm],metrics});
    if (fixed) {
      write(cellDir,'placement-start.json',{expected:placement,problems:[]});
      write(cellDir,'placement.json',{expected:placement,endProblems:[]});
    }
  }
}
