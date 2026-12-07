import type { PageRead } from './http-replay.ts';

export type BlockSample = PageRead | { ms: number; outcome?: never; positions?: never };

export function summarizeBlockSamples(samples: readonly BlockSample[]) {
  const ms = new Float64Array(samples.length);
  let http5xx = 0;
  let maxReactionEventBytes = 0;
  for (const [index, sample] of samples.entries()) {
    const { outcome, positions } = sample;
    ms[index] = sample.ms ?? NaN;
    if (outcome && 'status' in outcome && outcome.status >= 500) http5xx++;
    if (positions) {
      for (const { bytes } of positions) maxReactionEventBytes = Math.max(maxReactionEventBytes, bytes);
    }
  }
  return { ms, http5xx, maxReactionEventBytes };
}
