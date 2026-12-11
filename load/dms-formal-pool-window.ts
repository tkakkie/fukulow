import type { Evidence } from './dms-formal-judgment.ts';
import { counters, occupancy, occupancyEdges, outcomes, waits, waitEdges,
  type PoolSample } from './pool-stats-schema.ts';

export type PoolEvidence = {
  evidence: Evidence;
  reasons: string[];
  version?: number;
  window?: { baseline: number; end: number; samples: number; acquisitions: number };
};

export type ValidatedPoolWindow = {
  result: PoolEvidence & { window: NonNullable<PoolEvidence['window']> };
  delta: (key: string) => number;
};

type PoolWindowChecks = { requireAcquisitions: boolean; validateHistograms: boolean };

export const rejectedPoolEvidence = (reason: string): PoolEvidence => ({ evidence: {}, reasons: [reason] });
const rejectedPoolWindow = (reason: string) => ({ result: rejectedPoolEvidence(reason) });

const histogramInconsistent = (values: number[]) =>
  values.some((value, i) => value < 0 || (i > 0 && value < values[i - 1]));

export function histogramQuantile(buckets: number[], edges: number[], count: number, q: number): number {
  const values = [...buckets, count];
  if (histogramInconsistent(values)) {
    throw new Error('Inconsistent cumulative histogram deltas');
  }
  return [...edges, Number.MAX_SAFE_INTEGER][values.findIndex(value => value >= Math.ceil(q * count))];
}

export function poolSequenceReason(samples: PoolSample[]): string | undefined {
  // A restart or reader loss anywhere in the retained attempt is not evidence
  // from one uninterrupted process, even if it precedes the selected baseline.
  for(let i=1;i<samples.length;i++) {
    const f=samples[i].fields,p=samples[i-1].fields;
    if(f.version!==p.version)return 'Mixed pool_stats versions';
    if(Number(f.sample_sequence)<=Number(p.sample_sequence))return 'Non-monotonic sample_sequence (process restart)';
    if(Number(f.sample_sequence)!==Number(p.sample_sequence)+1)return 'sample_sequence gap (missing line or rotation loss)';
    if(counters.some(key=>Number(f[key])<Number(p[key])))return 'Cumulative counter decrease (process restart)';
    if(samples[i].at<=samples[i-1].at)return 'Non-monotonic pool sample timestamps';
  }
}

export function poolWindow(samples: PoolSample[], from: number, to: number, checks: PoolWindowChecks) {
  const reason = poolSequenceReason(samples);
  if (reason) return rejectedPoolWindow(reason);
  // Do not sort: order is evidence of replacement, loss or clock reversal.
  const start=samples.findLastIndex(row=>row.at<=from);
  if(start<0 || from-samples[start].at>2000)return rejectedPoolWindow('Missing baseline at or within 2 s before window start');
  const finish=samples.findIndex((row,i)=>i>start && row.at>=to);
  if(finish<0 || samples[finish].at-to>2000)return rejectedPoolWindow('Missing end row at or within 2 s after window end');
  const rows=samples.slice(start,finish+1);
  return validatePoolWindow(rows, rows.filter(row=>row.at>=from && row.at<=to), checks);
}

export function validatePoolWindow(rows: PoolSample[], raw: PoolSample[], {requireAcquisitions, validateHistograms}: PoolWindowChecks):
  ValidatedPoolWindow | ReturnType<typeof rejectedPoolWindow> {
  const evidence: Evidence = {};
  for(let i=0;i<rows.length;i++) {
    const f=rows[i].fields;
    if (validateHistograms) {
      if (histogramInconsistent([...waits, 'wait_count'].map(key => Number(f[key]))))
        return rejectedPoolWindow(`Inconsistent cumulative wait histogram at sample_sequence ${f.sample_sequence}`);
      if (histogramInconsistent([...occupancy, 'occupancy_count'].map(key => Number(f[key]))))
        return rejectedPoolWindow(`Inconsistent cumulative occupancy histogram at sample_sequence ${f.sample_sequence}`);
    }
    if(i===0)continue;
    const previous=rows[i-1];
    const gap=rows[i].at-previous.at;
    if(gap<=0 || gap>2000 || Number(f.sample_elapsed_ms)<=0 || Number(f.sample_elapsed_ms)>2000 || Math.abs(gap-Number(f.sample_elapsed_ms))>100)return rejectedPoolWindow('Sampling elapsed/wall-clock gap (maximum 2 s; clocks must agree within 100 ms)');
  }
  const first=rows[0],last=rows.at(-1)!;
  if(rows.length-1<(last.at-first.at)/1000*.99)return rejectedPoolWindow('Sampling coverage below 99% of expected one-second samples');
  const delta=(key:string)=>Number(last.fields[key])-Number(first.fields[key]);
  const acquisitions = delta('wait_count');
  if(requireAcquisitions && acquisitions===0)return rejectedPoolWindow('Zero acquisitions in measurement window');
  try {
    const p95 = histogramQuantile(waits.map(delta),waitEdges,acquisitions,.95);
    const p99 = histogramQuantile(waits.map(delta),waitEdges,acquisitions,.99);
    if (acquisitions > 0) {
      evidence['pool.p95']=p95/1000;
      evidence['pool.p99']=p99/1000;
    }
    if(delta('occupancy_count')!==rows.length-1)throw new Error('Occupancy count does not match emitted samples');
    evidence['pool.activeP95']=histogramQuantile(occupancy.map(delta),occupancyEdges,delta('occupancy_count'),.95);
  }catch(error) { return rejectedPoolWindow((error as Error).message); }
  if(!raw.length)return rejectedPoolWindow('Missing raw occupancy samples inside measurement window');
  evidence['pool.peak']=Math.max(...raw.map(row=>Number(row.fields.in_use)));
  evidence['pool.timeouts']=delta('acquire_timeout');
  for(const key of outcomes)evidence[`pool.${key}`]=delta(key);
  return {
    result: { evidence, reasons: [], version: Number(first.fields.version),
      window: { baseline: first.at, end: last.at, samples: rows.length, acquisitions } },
    delta,
  };
}
