import type { PageRead } from './http-replay.ts';

export type BlockSample = PageRead | { ms: number; outcome?: never; positions?: never };

// Traffic returns lane-major samples. Restore that order after taking both halves.
export function joinBlockHalves<T>(first: readonly T[], second: readonly T[], lanes: number) {
  const perLane = first.length / lanes;
  return Array.from({ length: lanes }, (_, lane) => {
    const start = lane * perLane;
    return [...first.slice(start, start + perLane), ...second.slice(start, start + perLane)];
  }).flat();
}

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
