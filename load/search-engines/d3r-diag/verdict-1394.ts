import { median } from './validity.ts';
import type { Counters } from './fixture.ts';
import type { Variant } from './variants.ts';

type Pair = {warm: number | null; cold: number | null};
export type Trial = Pair & {timeouts: readonly string[]};
export const material = (v1: Pair, vf: Pair) =>
  (v1.warm !== null && vf.warm !== null && v1.warm - vf.warm >= Math.max(5, vf.warm * 0.1)) ||
  (v1.cold !== null && vf.cold !== null && v1.cold - vf.cold >= Math.max(50, vf.cold * 0.1));

export const heapMaterial = (heap: number, index: number, w1: number | null, clone: number | null) =>
  (heap + index > 0 && heap >= (heap + index) * 0.25) ||
  (w1 !== null && clone !== null && clone <= 0.75 * w1);
export const dominant1394 = (share: number) => share >= 0.5;

export const noRegression = (v1: Trial, trial: Trial) =>
  v1.warm !== null && trial.warm !== null && trial.warm <= 1.1 * v1.warm + 2 &&
  v1.cold !== null && trial.cold !== null && trial.cold <= 1.1 * v1.cold + 20 &&
  trial.timeouts.every(timeout => v1.timeouts.includes(timeout));

export function effectiveness(v1: Pair, vf: Pair, variant: Pair) {
  if (v1.warm === null || v1.cold === null || vf.warm === null || vf.cold === null ||
    variant.warm === null || variant.cold === null) return {effective: false, warmReduction: null};
  const warmOverhead = v1.warm - vf.warm;
  const coldOverhead = v1.cold - vf.cold;
  const warmReduction = v1.warm - variant.warm;
  const coldReduction = v1.cold - variant.cold;
  return {effective: warmOverhead > 0 && coldOverhead > 0 &&
    warmReduction >= 0.5 * warmOverhead && coldReduction >= 0.5 * coldOverhead, warmReduction, coldReduction};
}

export const a2 = (term: string, counters?: Counters) =>
  term === 'api' && !!counters && counters.driving === 4704 && counters.probes === 2490 && counters.visits === 21;
export const a1 = (completed: number) => completed === 12;
export const exact = (ok: number, diffs: number, censusDiffs: number) => ok === 66 && diffs === 0 && censusDiffs === 0;

export type CandidateVariant = Extract<Variant, 'V2' | 'V3a' | 'V3b' | 'V4'>;
const simpler: Record<CandidateVariant, number> = {V2: 0, V3a: 1, V3b: 1, V4: 2};

export function recommend(anyMaterial: boolean, candidates: {variant: CandidateVariant; effective: boolean;
  t1WarmReduction: number | null}[]) {
  if (!anyMaterial) return {verdict: 'keep' as const};
  const ranked = candidates.filter(c => c.effective && c.t1WarmReduction !== null)
    .sort((a, b) => (b.t1WarmReduction ?? 0) - (a.t1WarmReduction ?? 0) || simpler[a.variant] - simpler[b.variant]);
  if (!ranked.length) return {verdict: 'keep' as const, reason: 'No eligible variant removed half of the overhead in both modes'};
  const [first, second] = ranked;
  const close = second && (first.t1WarmReduction ?? 0) - (second.t1WarmReduction ?? 0) <= 2;
  return {verdict: 'design proposal' as const, variant: close && simpler[second.variant] < simpler[first.variant]
    ? second.variant : first.variant};
}

export function selectionCost(values: {heap: number; index: number}[]) {
  const heap = median(values.map(value => value.heap));
  const index = median(values.map(value => value.index));
  return {heap, index, share: heap !== null && index !== null && heap + index > 0 ? heap / (heap + index) : null};
}
