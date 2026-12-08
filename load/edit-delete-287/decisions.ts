import { waitFields } from '../pool-before-after-diagnostic-logs.ts';
import type { PoolCut } from './pool.ts';

export const waitEdgesMs = waitFields.slice(0, -1).map(field => Number(field.split('_')[2]) / 1000);

export const poolWindow: {pending?: string; evaluate: (cuts: readonly PoolCut[], from: number, to: number) =>
  'PASS' | 'FAIL' | 'NOT EVALUATED'} = {
  pending: 'G3 pool wait requires a maintainer decision on the one-second histogram cuts.',
  evaluate(_cuts: readonly PoolCut[], _from: number, _to: number): 'PASS' | 'FAIL' | 'NOT EVALUATED' {
    return 'NOT EVALUATED';
  },
};

type ReplayCounts = {send: number; edit: number; delete: number};
export const replayMix: {pending?: string; counts: (smoke: boolean) => ReplayCounts | undefined} = {
  pending: 'G6 needs integer Edit and Delete counts for 1,000 positions.',
  counts: smoke => smoke ? {send: 2, edit: 1, delete: 1} : undefined,
};

export function requireResolvedCriteria() {
  const pending = [poolWindow.pending, replayMix.pending].filter(Boolean);
  if (pending.length) throw new Error(pending.join('\n'));
}
