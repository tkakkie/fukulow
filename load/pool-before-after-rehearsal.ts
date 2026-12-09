import { join } from 'node:path';
import { loadShortfall, readBatch, stepEvidence, type Batch } from './pool-before-after-evidence.ts';
import { cellName } from './pool-before-after-fixed-limits.ts';
import type { RehearsalSpec } from './pool-before-after-mode.ts';
import { settings } from './pool-before-after-summary.ts';

const reason=(error:unknown)=>error instanceof Error?error.message:'Invalid evidence';

export function checkRehearsal(dir:string,spec:RehearsalSpec) {
  const problems:string[]=[];
  const cells=spec.cells.map(cell=>({cell:cellName(cell),problems:[] as string[],
    steps:[] as {rate:number;problems:string[];loadNotGenerated:string[]}[]}));
  const byCell=new Map(cells.map(cell=>[cell.cell,cell]));
  let batch:Batch|undefined;
  try {
    batch=readBatch(dir,spec,(id,error)=>byCell.get(id)!.problems.push(reason(error)));
  } catch(error) {
    problems.push(reason(error));
  }
  for (const evidence of batch?.runs??[]) {
    const {scenario}=evidence.run;
    const cell=byCell.get(cellName(evidence.run))!;
    cell.steps=settings.rates.map((rate,index)=>{
      const read=stepEvidence(evidence,scenario,index);
      return {rate,problems:'problem' in read?[read.problem]:[],
        loadNotGenerated:'operations' in read?read.operations.filter(loadShortfall).map(op=>op.name):[]};
    });
  }
  const clean=problems.length===0&&cells.every(cell=>cell.problems.length===0&&
    cell.steps.length===settings.rates.length&&cell.steps.every(step=>step.problems.length===0));
  return {clean,problems,cells};
}

export function finishRehearsal(dir:string,spec:RehearsalSpec,
  summary:{scope:string;checks?:{problems:string[]}[]},save:(path:string,data:object)=>void) {
  const path=join(dir,'summary.json');
  save(path,summary);
  const checks=checkRehearsal(dir,spec);
  save(join(dir,'rehearsal-checks.json'),checks);
  // The Mac rehearsal's own checks (#196 decision b) still apply as well.
  const clean=checks.clean&&(summary.checks??[]).every(check=>!check.problems.length);
  save(path,{...summary,rehearsalClean:clean});
  return clean;
}
