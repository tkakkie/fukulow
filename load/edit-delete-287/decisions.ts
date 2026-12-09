import { waitFields } from '../pool-before-after-diagnostic-logs.ts';
import { histogramDelta, type PoolCut } from './pool.ts';

export const waitEdgesMs = waitFields.slice(0, -1).map(field => Number(field.split('_')[2]) / 1000);

export function waitPercentile(totals: readonly number[], fraction: number, limit: number) {
  const bucket = totals.findIndex(value => value >= Math.ceil(fraction * totals.at(-1)!));
  const upper = waitEdgesMs[bucket] ?? Infinity;
  const lower = waitEdgesMs[bucket - 1] ?? 0;
  return upper <= limit ? 'PASS' : lower >= limit ? 'FAIL' : 'NOT EVALUATED';
}

export function poolWait(windows: readonly PoolCut[][]) {
  const totals = histogramDelta(windows);
  if (!totals) return 'NOT EVALUATED';
  const verdicts = [waitPercentile(totals, 0.95, 10), waitPercentile(totals, 0.99, 50)];
  return verdicts.includes('FAIL') ? 'FAIL' : verdicts.includes('NOT EVALUATED') ? 'NOT EVALUATED' : 'PASS';
}

type ReplayCounts = {send: number; edit: number; delete: number};
export const replayMix = (smoke: boolean): ReplayCounts =>
  smoke ? {send: 2, edit: 1, delete: 1} : {send: 667, edit: 238, delete: 95};
