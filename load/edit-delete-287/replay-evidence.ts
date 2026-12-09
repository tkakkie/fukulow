import { nearestRank } from '../harness-core/nearest-rank.ts';
import { replayMix } from './decisions.ts';
import type { Operation } from './plan.ts';
import type { RequestSample } from './traffic.ts';

export type ReplayEvidence = {latencyMs: number[]; errors: number; positioned: number; counts: Record<Operation, number>;
  preparation?: Pick<RequestSample, 'operation' | 'status' | 'error'>[]};

export function replayP95(row: ReplayEvidence | undefined, positions: number, reads: number, mixed: boolean) {
  if (row && Number.isSafeInteger(row.errors) && row.errors > 0) return {status: 'FAIL'} as const;
  const counts = mixed ? replayMix(false) : {send: positions, edit: 0, delete: 0};
  if (!row || row.errors !== 0 || row.positioned !== positions ||
    !Object.entries(counts).every(([op, n]) => row.counts?.[op as Operation] === n) ||
    !Array.isArray(row.latencyMs) || row.latencyMs.length !== reads ||
    !row.latencyMs.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0))
    return {status: 'NOT EVALUATED'} as const;
  return {status: 'PASS', ms: nearestRank([...row.latencyMs].sort((a, b) => a - b), 0.95)!} as const;
}
