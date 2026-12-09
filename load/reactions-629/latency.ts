import { nearestRank } from '../harness-core/nearest-rank.ts';
import { spread } from '../slice5/judge.ts';
import { config } from './config.ts';

const { blockOrder, timedRequestsPerBlock, budgets } = config.replay;
const sorted = (samples: readonly number[]) => [...samples].sort((a, b) => a - b);

function summarize(blocks: readonly (readonly number[])[]) {
  const blockP95 = blocks.map(samples => nearestRank(sorted(samples), 0.95)!);
  const pooled = sorted(blocks.flat());
  return {
    p50: nearestRank(pooled, 0.5)!,
    p95: nearestRank(pooled, 0.95)!,
    blockP95,
    spread: spread(blockP95),
  };
}

export function judgeLatency(b: readonly (readonly number[])[], a: readonly (readonly number[])[]) {
  const hasRawSamples = (blocks: readonly (readonly number[])[]) =>
    blocks.length === blockOrder.length && Array.from(blocks).every(samples =>
      samples?.length === timedRequestsPerBlock && Array.from(samples).every(ms => Number.isFinite(ms) && ms >= 0));
  if (!hasRawSamples(b) || !hasRawSamples(a)) return { status: 'INVALID' as const, reason: 'missing or invalid raw samples' };

  const arms = { B: summarize(b), A: summarize(a) };
  if (Object.values(arms).some(arm => !Number.isFinite(arm.spread) || arm.spread > budgets.blockP95SpreadPercent / 100)) {
    return { status: 'INVALID' as const, reason: 'undefined p95 spread or spread above 10%', arms };
  }
  return { status: 'PASS' as const, arms };
}
