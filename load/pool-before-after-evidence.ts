import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { bCommit } from './pool-before-after-args.ts';
import { appendCountsProblem, condition, legacyCondition } from './pool-before-after-analyze.ts';
import { generatorConfig, generatorMetadata } from './pool-before-after-config.ts';
import { cellName, fixedVersion, operationRates } from './pool-before-after-fixed-limits.ts';
import type { BatchSpec } from './pool-before-after-mode.ts';
import { continuousReaderComplete, plan, settings, type Lane, type Run, type Scenario } from './pool-before-after-summary.ts';
import { countNames, type FixedMetrics, type Operation, type OperationMetrics, type WholeRequest } from './pool-before-after-whole-request.ts';

export type EvidenceRun = { run:Run; metrics:FixedMetrics };
export type Batch = { aCommit:string; harnessCommit:string; harnessHashes:Record<string,unknown>; batchId:string; version:number; runs:EvidenceRun[] };
type RecordValue = Record<string,unknown>;

const sha = (v:unknown): v is string => typeof v==='string' && /^[0-9a-f]{40}$/.test(v);
const uuid = (v:unknown): v is string => typeof v==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const record = (v:unknown): v is RecordValue => !!v && typeof v==='object' && !Array.isArray(v);
function requireEvidence(ok:unknown, reason:string): asserts ok {
  if (!ok) throw new Error(reason);
}
function json(dir:string,file:string): RecordValue {
  let value:unknown;
  try { value=JSON.parse(readFileSync(join(dir,file),'utf8')); }
  catch { throw new Error(`Missing or unreadable ${file}`); }
  requireEvidence(record(value),`Invalid ${file}`);
  return value;
}

function marked(value:RecordValue, spec:BatchSpec) {
  return spec.marks ? value.rehearsal===true && value.evidence===false :
    (value.rehearsal===undefined || value.rehearsal===false) && value.evidence!==false;
}

function eligible(value:RecordValue, spec:BatchSpec) {
  return value.scope===spec.scope && value.smoke===false && marked(value,spec) &&
    !['label','matrix','stageHooks','stagePatch','stagePatches'].some(key=>Object.hasOwn(value,key));
}

export function readBatch(dir:string, spec:BatchSpec, onCellProblem?:(id:string,error:unknown)=>void):Batch {
  const {mode,placement,cells:expected}=spec;
  const metadata=json(dir,'metadata.json');
  const summary=json(dir,'summary.json');
  const tag=metadata.fixedLimits;
  // Replay completed v1 runs with their original evidence rules. A rehearsal must exercise the current fixture.
  requireEvidence(eligible(metadata,spec) && eligible(summary,spec) &&
    record(tag) && (tag.version===fixedVersion || (!spec.marks && tag.version===1)) && tag.mode===mode && uuid(tag.batchId) &&
    summary.complete===true && equal(summary.cleanupErrors,[]) && summary.mode===(placement?mode:undefined),
  'Expected a complete, unpatched '+mode+' batch');
  const matchingTag=(value:RecordValue)=>!spec.marks && !Object.hasOwn(value,'fixedLimits') ||
    equal(value.fixedLimits,tag);
  requireEvidence(matchingTag(summary),'Missing or conflicting summary tag');
  requireEvidence(record(metadata.machine) && metadata.machine.platform===spec.platform &&
    (!placement || (metadata.distribution==='ubuntu' && equal(metadata.placement,placement))),
  'Wrong measurement host');
  const {commits,harnessCommit,harnessHashes}=metadata;
  requireEvidence(record(commits) && sha(commits.A) && commits.A!==bCommit && commits.B===(placement?undefined:bCommit) &&
    sha(harnessCommit) && metadata.dirty==='' && record(harnessHashes) && Object.keys(harnessHashes).length>0 &&
    Object.values(harnessHashes).every(hash=>typeof hash==='string' && /^[0-9a-f]{64}$/.test(hash)),
  'Missing or invalid commit provenance');
  const fixtureCondition=tag.version===1?legacyCondition:condition;
  requireEvidence(metadata.harnessCondition===fixtureCondition && equal(metadata.settings,settings) &&
    equal(metadata.generator,generatorMetadata(false)), 'Workload or generator plan mismatch');
  const dirs=readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isDirectory()).map(entry=>entry.name);
  requireEvidence(equal(dirs.sort(),expected.map(cellName).sort()),'Missing or extra run directories');
  const summaryRuns=summary.runs;
  requireEvidence(Array.isArray(summaryRuns) && summaryRuns.length===expected.length,'Missing or extra runs in summary');
  const runIds=new Set<string>();
  let armAExpectsCounts:boolean|undefined;
  const readCell=(cell:typeof expected[number],i:number):EvidenceRun=>{
    const id=cellName(cell);
    const run=summaryRuns[i];
    const result=json(dir,`${id}/results.json`);
    const cellMetadata=json(dir,`${id}/metadata.json`);
    requireEvidence(record(run) && [run,result,cellMetadata].every(value=>eligible(value,spec) && matchingTag(value) &&
      value.scenario===cell.scenario && value.pair===cell.pair && value.arm===cell.arm) &&
      cellMetadata.commit===commits[cell.arm] && Object.entries(run).every(([key,value])=>equal(result[key],value)),
    `${id}: missing or conflicting run identity or results`);
    const file=json(dir,`${id}/fixed-metrics.json`);
    const metrics=file.metrics;
    requireEvidence(marked(file,spec) && file.version===tag.version && file.mode===mode && file.cell===id &&
      file.batchId===tag.batchId && file.commit===commits[cell.arm] &&
      record(metrics) && uuid(metrics.runId) && !runIds.has(metrics.runId),
    `${id}: missing, mismatched or duplicate metrics identity`);
    runIds.add(metrics.runId);
    if (tag.version===fixedVersion) {
      const counts=json(dir,`${id}/seed-counts-before-load.json`);
      requireEvidence(marked(counts,spec) && equal(counts.fixedLimits,tag) && counts.cell===id && counts.condition===fixtureCondition &&
        cellMetadata.harnessCondition===fixtureCondition && typeof counts.expected==='boolean' &&
        (cell.arm==='B' ? counts.expected===false : armAExpectsCounts===undefined || counts.expected===armAExpectsCounts) &&
        counts.problem===undefined && !appendCountsProblem(counts.state,counts.expected),
      `${id}: missing or conflicting message_append_counts fixture evidence`);
      if (cell.arm==='A') armAExpectsCounts=counts.expected;
    }
    if (placement) {
      const start=json(dir,`${id}/placement-start.json`);
      const end=json(dir,`${id}/placement.json`);
      requireEvidence([start,end].every(value=>marked(value,spec) && matchingTag(value) && equal(value.expected,placement)) &&
        equal(start.problems,[]) && equal(end.endProblems,[]), `${id}: missing or failed placement readback`);
    }
    requireEvidence(Array.isArray(run.steps) && Array.isArray(metrics.steps) &&
      [run.steps,metrics.steps].every(steps=>steps.length===settings.rates.length &&
        steps.every((step,j)=>record(step) && step.rate===settings.rates[j])),
    `${id}: missing, duplicate or out-of-order steps`);
    return {run:run as Run,metrics:metrics as FixedMetrics};
  };
  const runs:EvidenceRun[]=[];
  for (const [i,cell] of expected.entries()) {
    try { runs.push(readCell(cell,i)); }
    catch (error) {
      if (!onCellProblem) throw error;
      onCellProblem(cellName(cell),error);
    }
  }
  return {aCommit:commits.A,harnessCommit,harnessHashes,batchId:tag.batchId,version:tag.version,runs};
}

const integer=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0;
const duration=(v:unknown):v is number=>typeof v==='number' && Number.isFinite(v) && v>=0;
const fullPlan=plan();
const readerSeconds=generatorConfig().duration;
function counts(lane:Lane|undefined, rate:number, seconds:number) {
  return record(lane) && lane.rate===rate && lane.seconds===seconds &&
    countNames.every(key=>integer(lane[key])) && integer(lane.droppedIterations) &&
    lane.attempted===lane.accepted+lane.rejected429+lane.rejected503+lane.otherErrors+lane.clientTimeouts+lane.transportErrors &&
    lane.attempted+lane.droppedIterations<=rate*seconds+1 &&
    (lane.accepted===0 ? lane.p95===null && lane.p99===null : ordered(lane.p95,lane.p99));
}
function ordered(lo:unknown, hi:unknown) {
  return duration(lo) && duration(hi) && lo<=hi;
}
function whole(latency:WholeRequest, accepted:number) {
  return record(latency) && latency.count===accepted &&
    (accepted===0 ? latency.p50===null && latency.p95===null && latency.p99===null :
      ordered(latency.p50,latency.p95) && ordered(latency.p95,latency.p99));
}

export type MeasuredOperation = {name:Operation;lane:Lane;metrics:OperationMetrics};
type StepEvidence = {operations:MeasuredOperation[]} | {problem:string};

const minimumOfferedPercent=100*settings.minimumOfferedFraction;
export function loadShortfall({lane,metrics:{planned,dropped}}:MeasuredOperation) {
  return dropped>0 || 100*lane.attempted<minimumOfferedPercent*planned;
}

export function stepEvidence({run,metrics}:EvidenceRun, scenario:Scenario, index:number):StepEvidence {
  const {rate,seconds}=fullPlan[index];
  const reader=run.reader;
  const row=run.steps?.[index];
  const operations=metrics.steps?.[index]?.operations;
  const rateEntries=Object.entries(operationRates(scenario,rate)) as [Operation,number][];
  if (!row || row.seconds!==seconds || !record(operations) || Object.keys(operations).length!==rateEntries.length ||
      (scenario==='send' && (Object.hasOwn(row,'reads') || Object.hasOwn(row,'signin')))) {
    return {problem:'Missing or mismatched step settings'};
  }
  if (!counts(reader,settings.otherOrganizationRate,readerSeconds) || reader.attempted===0 ||
      !integer(metrics.readerDrainDrops)) return {problem:'Missing or invalid continuous reader evidence'};
  let drops=metrics.readerDrainDrops;
  const drainCounts={...reader};
  for (const [i,step] of metrics.steps.entries()) {
    const dropped=step.operations?.reader?.dropped;
    if (!integer(dropped)) return {problem:'Missing reader drop attribution'};
    drops+=dropped;
    const window=run.steps[i]?.reader;
    if (!record(window) || !countNames.every(key=>integer(window[key]))) return {problem:'Missing or invalid reader window counts'};
    for (const key of countNames) drainCounts[key]-=window[key];
  }
  if (drops!==reader.droppedIterations || row.reader?.droppedIterations!==drops) return {problem:'Reader drop attribution does not match continuous total'};
  if (countNames.some(key=>drainCounts[key]<0)) return {problem:'Reader window counts exceed continuous totals'};
  if (metrics.readerDrainDrops>0) return {problem:'Other-Organization reader dropped arrivals during a drain'};
  // Attributed window drops can be judged at their own rates in Part 2.
  if (!continuousReaderComplete({attempted:reader.attempted+drops,droppedIterations:0},readerSeconds)) {
    return {problem:'Incomplete continuous reader arrivals'};
  }
  const resources=row.evidence;
  if (!record(resources) || resources.complete!==continuousReaderComplete(reader,readerSeconds) ||
    !integer(resources.samples) || resources.samples===0 || resources.samplingErrors!==0 ||
    !duration(resources.maxSampleGapMs) || resources.maxSampleGapMs>2500) return {problem:'Missing or invalid resource evidence'};
  const measurements:MeasuredOperation[]=[];
  for (const [name,laneRate] of rateEntries) {
    const lane=row[name];
    const data=operations[name];
    // The legacy reader row repeats the continuous drop total. Use only the
    // attributed drops to check the counts for this window.
    if (!record(lane) || !record(data) || !integer(data.dropped) ||
        !counts({...lane,droppedIterations:data.dropped},laneRate,seconds) ||
        data.planned!==laneRate*seconds || data.started!==lane.attempted ||
        (name!=='reader' && data.dropped!==lane.droppedIterations) || !whole(data.wholeRequestMs,lane.accepted)) {
      return {problem:`${name}: missing or invalid counts or latency`};
    }
    measurements.push({name,lane,metrics:data});
  }
  if (row.send.rejected429>0) return {problem:'Send rate limit interfered (429)'};
  return {operations:measurements};
}
