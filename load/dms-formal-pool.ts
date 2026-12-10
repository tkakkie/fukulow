import type { Evidence } from './dms-formal-judgment.ts';

import { counters, occupancy, occupancyEdges, outcomes, parseProductionPoolLine, waits, waitEdges,
  type PoolSample } from './pool-stats-schema.ts';

export { occupancyEdges, parseProductionPoolLine, waitEdges, type PoolSample } from './pool-stats-schema.ts';
export type PoolRetention = { complete:boolean; startedAt:number; endedAt:number; reason?:string };
type PoolEvidence = {
  evidence: Evidence;
  reasons: string[];
  version?: number;
  window?: { baseline: number; end: number; samples: number; acquisitions: number };
};
function poolSamples(lines: string[], from: number, to: number, retention: PoolRetention | undefined, split: boolean): PoolSample[] | string {
  if(!retention || retention.complete!==true)return 'Missing or incomplete app log retention manifest'+(retention?.reason?': '+retention.reason:'');
  if(retention.startedAt>from || retention.endedAt<to || !Number.isFinite(retention.startedAt) || !Number.isFinite(retention.endedAt))return 'App log capture does not cover measurement window';
  if(!Number.isFinite(from) || !Number.isFinite(to) || to<=from)return 'Invalid measurement window';
  const samples:PoolSample[]=[];
  for(const line of lines) {
    if(/measure_(hold|pool)/.test(line))return 'Rejected measure_hold/measure_pool instrumentation';
    const sample=parseProductionPoolLine(line);
    if(sample) {
      // These budgets judge the whole single pool. A split needs its own evidence criteria.
      if(!split && sample.pool!=='general')return 'Formal pool budgets require a single general pool';
      if(sample.fields.coverage!=='application_after_connect')return 'Unsupported coverage: '+sample.fields.coverage;
      if(sample.fields.uncovered_paths!=='startup_connect,migration_commands')return 'Unsupported uncovered_paths: '+sample.fields.uncovered_paths;
      samples.push(sample);
    }
    else if(line.includes('pool_stats'))return 'Invalid pool_stats version, exact field set, types or timestamp';
  }
  return samples.length ? samples : 'Missing pool_stats lines';
}

export function productionPoolEvidence(lines:string[],from:number,to:number,retention?:PoolRetention): PoolEvidence {
  const samples = poolSamples(lines, from, to, retention, false);
  return typeof samples === 'string' ? { evidence: {}, reasons: [samples] } : poolWindow(samples, from, to, true);
}

export function pilotPoolReasons(lines: string[], from: number, to: number, retention?: PoolRetention): string[] {
  const samples = poolSamples(lines, from, to, retention, true);
  if (typeof samples === 'string') return [samples];
  if (!samples.some(row => row.fields.version === 3)) return poolWindow(samples, from, to, true).reasons;
  if (samples.some(row => row.fields.version !== 3)) return ['Mixed pool_stats versions'];
  // The pilot checks evidence completeness. Apply the same collection checks
  // to each emitted stream; the acquisition minimum still covers the whole app.
  const results = (['general', 'send_preflight', 'send_admitted'] as const).map(pool => {
    const stream = samples.filter(row => row.pool === pool);
    const result = stream.length ? poolWindow(stream, from, to, false) : { reasons: ['Missing pool_stats lines'], window: undefined };
    return { ...result, reasons: result.reasons.map(reason => `${pool}: ${reason}`) };
  });
  const reasons = results.flatMap(result => result.reasons);
  if (reasons.length) return reasons;
  return results.some(result => (result.window?.acquisitions ?? 0) > 0) ? [] : ['Zero acquisitions in measurement window'];
}

function poolWindow(samples: PoolSample[], from: number, to: number, requireAcquisitions: boolean): PoolEvidence {
  const evidence: Evidence = {};
  const fail = (reason: string): PoolEvidence => ({ evidence: {}, reasons: [reason] });
  // A restart or reader loss anywhere in the retained attempt is not evidence
  // from one uninterrupted process, even if it precedes the selected baseline.
  for(let i=1;i<samples.length;i++) {
    const f=samples[i].fields,p=samples[i-1].fields;
    if(f.version!==p.version)return fail('Mixed pool_stats versions');
    if(Number(f.sample_sequence)<=Number(p.sample_sequence))return fail('Non-monotonic sample_sequence (process restart)');
    if(Number(f.sample_sequence)!==Number(p.sample_sequence)+1)return fail('sample_sequence gap (missing line or rotation loss)');
    if(counters.some(key=>Number(f[key])<Number(p[key])))return fail('Cumulative counter decrease (process restart)');
    if(samples[i].at<=samples[i-1].at)return fail('Non-monotonic pool sample timestamps');
  }
  // Do not sort: order is evidence of replacement, loss or clock reversal.
  const start=samples.findLastIndex(row=>row.at<=from);
  if(start<0 || from-samples[start].at>2000)return fail('Missing baseline at or within 2 s before window start');
  const finish=samples.findIndex((row,i)=>i>start && row.at>=to);
  if(finish<0 || samples[finish].at-to>2000)return fail('Missing end row at or within 2 s after window end');
  const rows=samples.slice(start,finish+1);
  for(let i=0;i<rows.length;i++) {
    const f=rows[i].fields;
    if(i===0)continue;
    const previous=rows[i-1];
    const gap=rows[i].at-previous.at;
    if(gap<=0 || gap>2000 || Number(f.sample_elapsed_ms)<=0 || Number(f.sample_elapsed_ms)>2000 || Math.abs(gap-Number(f.sample_elapsed_ms))>100)return fail('Sampling elapsed/wall-clock gap (maximum 2 s; clocks must agree within 100 ms)');
  }
  const first=rows[0],last=rows.at(-1)!;
  if(rows.length-1<(last.at-first.at)/1000*.99)return fail('Sampling coverage below 99% of expected one-second samples');
  const delta=(key:string)=>Number(last.fields[key])-Number(first.fields[key]);
  const acquisitions = delta('wait_count');
  if(requireAcquisitions && acquisitions===0)return fail('Zero acquisitions in measurement window');
  const quantile=(keys:string[],edges:number[],count:number,q:number)=>{
    const values=[...keys.map(delta),count];
    if(values.some((value,i)=>value<0 || (i>0 && value<values[i-1])))throw new Error('Inconsistent cumulative histogram deltas');
    return [...edges,Number.MAX_SAFE_INTEGER][values.findIndex(value=>value>=Math.ceil(q*count))];
  };
  try {
    const p95 = quantile(waits,waitEdges,acquisitions,.95);
    const p99 = quantile(waits,waitEdges,acquisitions,.99);
    if (acquisitions > 0) {
      evidence['pool.p95']=p95/1000;
      evidence['pool.p99']=p99/1000;
    }
    if(delta('occupancy_count')!==rows.length-1)throw new Error('Occupancy count does not match emitted samples');
    evidence['pool.activeP95']=quantile(occupancy,occupancyEdges,delta('occupancy_count'),.95);
  }catch(error) { return fail((error as Error).message); }
  const raw=rows.filter(row=>row.at>=from && row.at<=to);
  if(!raw.length)return fail('Missing raw occupancy samples inside measurement window');
  evidence['pool.peak']=Math.max(...raw.map(row=>Number(row.fields.in_use)));
  evidence['pool.timeouts']=delta('acquire_timeout');
  for(const key of outcomes)evidence[`pool.${key}`]=delta(key);
  return {evidence,reasons:[],version:Number(first.fields.version),window:{baseline:first.at,end:last.at,samples:rows.length,acquisitions}};
}
