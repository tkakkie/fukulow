import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { aboveP95Limit, fixedLimitFailures, fixedPass } from './pool-before-after-fixed-limits.ts';
import { readBatch, stepEvidence, type Batch, type EvidenceRun, type MeasuredOperation } from './pool-before-after-evidence.ts';
import { judgePair, pairs, scenarios, settings, type Cell, type Scenario } from './pool-before-after-summary.ts';

type Status = 'PASS' | 'FAIL' | 'NOT EVALUATED';
type Decision = {status:Status;reason?:string};
type PairDecision = (Decision & {method:'comparison';comparison?:Cell}) |
  {method:'fixed limits';reason:string;comparison:Cell};

function statusOf(rows: Decision[]):Status {
  if (rows.some(row=>row.status==='FAIL')) return 'FAIL';
  return rows.length>0 && rows.every(row=>row.status==='PASS') ? 'PASS' : 'NOT EVALUATED';
}

const minimumOfferedPercent=100*settings.minimumOfferedFraction;
function short({metrics:{planned,started,dropped}}:MeasuredOperation) {
  return dropped>0 || 100*started!<minimumOfferedPercent*planned;
}

function serverSign({name,lane,metrics}:MeasuredOperation) {
  return lane.rejected503>0 || lane.rejected429>0 || lane.otherErrors>0 ||
    lane.clientTimeouts>0 || aboveP95Limit(name,metrics.wholeRequestMs.p95!);
}

function compare(b:EvidenceRun,a:EvidenceRun,scenario:Scenario,index:number):PairDecision {
  const baseline=stepEvidence(b,scenario,index), candidate=stepEvidence(a,scenario,index);
  if ('problem' in baseline || 'problem' in candidate) {
    const reasons=[...('problem' in baseline?[`B: ${baseline.problem}`]:[]),...('problem' in candidate?[`A: ${candidate.problem}`]:[])];
    return {method:'comparison',status:'NOT EVALUATED',reason:reasons.join('; ')};
  }
  const comparison=judgePair(b.run,a.run,scenario,settings.rates[index]);
  // A fully supported comparison failure stays final, including the legacy
  // success-rate failure when the candidate recorded zero successes.
  if (comparison.status==='FAIL') return {method:'comparison',status:'FAIL',reason:comparison.reason,comparison};
  if ([...baseline.operations,...candidate.operations].some(op=>op.lane.accepted===0)) {
    return {method:'comparison',status:'NOT EVALUATED',reason:'Zero successful requests',comparison};
  }
  const affected=baseline.operations.filter(short);
  if (affected.length) {
    if (affected.every(serverSign)) return {method:'fixed limits',reason:`B shortfall with server signs (${affected.map(op=>op.name).join(', ')})`,comparison};
    return {method:'comparison',status:'NOT EVALUATED',reason:`B shortfall without a server sign for ${affected.filter(op=>!serverSign(op)).map(op=>op.name).join(', ')}`,comparison};
  }
  if (comparison.status==='REPORT ONLY') return {method:'fixed limits',reason:comparison.reason!,comparison};
  return {method:'comparison',status:comparison.status,reason:comparison.reason,comparison};
}

function fixedRun(run:EvidenceRun, scenario:Scenario,index:number):Decision {
  const step=stepEvidence(run,scenario,index);
  if ('problem' in step) return {status:'NOT EVALUATED',reason:step.problem};
  if (step.operations.some(op=>op.lane.accepted===0)) return {status:'NOT EVALUATED',reason:'Zero successful requests'};
  const affected=step.operations.filter(short);
  if (affected.length) return {
    status:affected.every(serverSign)?'FAIL':'NOT EVALUATED',
    reason:`A could not be given the load (${affected.map(op=>`${op.name}: ${serverSign(op)?'server sign':'no server sign'}`).join(', ')})`,
  };
  if (run.metrics.readerDrainDrops>0) return {status:'NOT EVALUATED',reason:'Other-Organization reader dropped arrivals during a drain'};
  const failures=step.operations.flatMap(({name,lane,metrics})=>
    fixedLimitFailures(name,lane.attempted,lane.accepted,metrics.wholeRequestMs).map(limit=>`${name} ${limit}`));
  return failures.length ? {status:'FAIL',reason:failures.join(', ')} : {status:'PASS'};
}

function judgeStep(part1:Batch,part2:Batch,scenario:Scenario,index:number) {
  const routes=pairs().map((_,i)=>{
    const pair=i+1;
    const inPair=part1.runs.filter(({run})=>run.scenario===scenario && run.pair===pair);
    const verdict=compare(inPair.find(({run})=>run.arm==='B')!,inPair.find(({run})=>run.arm==='A')!,scenario,index);
    return {pair,...verdict};
  });
  const fixed=routes.some(pair=>pair.method==='fixed limits') ?
    part2.runs.filter(({run})=>run.scenario===scenario).map(run=>({run:run.run.pair,...fixedRun(run,scenario,index)})) : [];
  const fixedStatus=statusOf(fixed);
  const comparison=routes.map(pair=>pair.method==='fixed limits'?{...pair,status:fixedStatus}:pair);
  const status=statusOf(comparison);
  return {scenario,rate:settings.rates[index],status,reported:status==='PASS' && fixed.length?fixedPass:status,
    comparison,fixed};
}

export function verdict(part1:Batch,part2:Batch) {
  const errors:string[]=[];
  if (part1.aCommit!==part2.aCommit) errors.push('A commit mismatch');
  if (part1.harnessCommit!==part2.harnessCommit || !equal(part1.harnessHashes,part2.harnessHashes)) errors.push('Harness commit or source hash mismatch');
  const runIds=new Set(part1.runs.map(run=>run.metrics.runId));
  if (part1.batchId===part2.batchId || part2.runs.some(run=>runIds.has(run.metrics.runId))) errors.push('Repeated evidence across the two parts');
  if (errors.length) return rejected(errors);
  const steps=scenarios.flatMap(scenario=>settings.rates.map((_,i)=>judgeStep(part1,part2,scenario,i)));
  return {status:statusOf(steps),mixed250:steps.find(step=>step.scenario==='mixed' && step.rate===250)!,steps,errors,
    evidence:{aCommit:part1.aCommit,harnessCommit:part1.harnessCommit,part1BatchId:part1.batchId,part2BatchId:part2.batchId}};
}

function rejected(errors:string[]) {
  return {status:'NOT EVALUATED' as const,mixed250:{scenario:'mixed' as const,rate:250,status:'NOT EVALUATED' as const,
    reported:'NOT EVALUATED' as const},steps:[],errors};
}

export function verdictFromDirectories(part1:string,part2:string) {
  const errors:string[]=[];
  const read=(dir:string, part:1|2)=>{
    try { return readBatch(dir,part===1?'formal':'fixed-limits'); }
    catch (error) { errors.push(`Part ${part}: ${error instanceof Error?error.message:'Invalid evidence'}`); }
  };
  const comparison=read(part1,1), fixed=read(part2,2);
  return comparison && fixed ? verdict(comparison,fixed) : rejected(errors);
}

export function verdictReport(result:ReturnType<typeof verdictFromDirectories>) {
  const lines=[
    '# #519 fixed-limits verdict',
    '',
    `**Overall:** ${result.status}`,
    '',
    `**#519 mixed 250/s:** ${result.mixed250.reported}`,
  ];
  if (result.errors.length) lines.push('',...result.errors.map(error=>`- ${error}`));
  for (const step of result.steps) {
    lines.push('',`## ${step.scenario} ${step.rate}/s — ${step.reported}`,'');
    for (const pair of step.comparison) {
      const status=pair.method==='fixed limits'?`Part 2 ${pair.status}`:pair.status;
      lines.push(`- Pair ${pair.pair}: ${status}${pair.reason?` (${pair.reason})`:''}`);
    }
    for (const run of step.fixed) lines.push(`- Part 2 run ${run.run}: ${run.status}${run.reason?` (${run.reason})`:''}`);
  }
  return lines.join('\n')+'\n';
}

if (import.meta.main) {
  const [part1,part2,...extra]=process.argv.slice(2);
  if (!part1 || !part2 || extra.length) throw new Error('Usage: node load/pool-before-after-verdict.ts PART1_DIRECTORY PART2_DIRECTORY');
  const result=verdictFromDirectories(part1,part2);
  writeFileSync(join(part1,'fixed-limits-verdict.json'),JSON.stringify(result,null,2)+'\n');
  writeFileSync(join(part1,'fixed-limits-verdict.md'),verdictReport(result));
  console.log(verdictReport(result));
}
