import type { Sample } from './blocks.ts';
import type { CensusQuery } from './census.ts';
import type { Counters, Fixture } from './fixture.ts';
import type { HostCheck } from './host.ts';
import { criteria } from './joint-criteria.ts';
import type { Visibility } from './stats.ts';

export const fingerprintV1 = {
  'T1-224-V1': {driving: 4704, probes: 2490, visits: 21, selection: 32768},
  'T4a-224-V1': {driving: 2513, probes: 6173, visits: 21, selection: 103338},
  'L1-224-V1': {driving: 4704, probes: 33429, visits: 21, selection: 131072},
  'T4a-1-V1': {driving: 7, probes: 17, visits: 2, selection: 4097},
} satisfies Record<string, Counters>;
export function fingerprints(previous: Fixture['previous']): Record<string, Counters> {
  return {...fingerprintV1, 'T1-224-V0': {...previous.T1, selection: 0},
    'L1-224-V0': {...previous.L1, selection: 0}};
}
export const equalCounters = (a: Counters, b?: Counters) =>
  !!b && a.driving === b.driving && a.probes === b.probes && a.visits === b.visits && a.selection === b.selection;

export function stableVisibility(start: Visibility, end: Visibility) {
  if (![start, end].every(v => v.pages > 0 && v.allVisible >= 0 && v.allVisible <= v.pages)) return false;
  // Work with counts to preserve the inclusive boundary at 0.1 percentage points.
  const shift = BigInt(start.allVisible) * BigInt(end.pages) - BigInt(end.allVisible) * BigInt(start.pages);
  return (shift < 0 ? -shift : shift) * BigInt(100 / criteria.validity.visibilityDriftPoints) <=
    BigInt(start.pages) * BigInt(end.pages) &&
    start.vacuum === end.vacuum && start.autovacuum === end.autovacuum && start.statsReset === end.statsReset;
}

export function median(values: number[]) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
export function coldReads(samples: number[]) {
  const mid = median(samples);
  return mid !== null && mid > 0 && samples.every(read => read >= criteria.validity.coldReadMedianFraction * mid);
}
export const provenCold = (proof: {restarted: boolean; dropped: boolean; postmaster?: string}, postmaster: string) =>
  proof.restarted && proof.dropped && !!proof.postmaster && Date.parse(proof.postmaster) === Date.parse(postmaster);
export const positiveIo = (sample: Pick<Sample, 'outcome' | 'facts'>) =>
  sample.outcome === '> 60 s' || (sample.facts?.ioReadMs ?? 0) > 0;
export const clean = (host: HostCheck) => host.lock && host.idle && host.performance && host.errors.length === 0;
export const sufficientM = (count: number) => count >= 3;
export const validExactness = (record: {variant: string; verdict: string}) => record.variant !== 'V1' || record.verdict === 'OK';
export const allPresent = (planned: string[], observed: string[]) =>
  new Set(planned).size === planned.length && planned.length === observed.length &&
  new Set(observed).size === observed.length && planned.every(key => observed.includes(key));

export const censusMatches = (expected: Pick<CensusQuery, 'chosen' | 'saturated'>, actual: {chosen: string; saturated: number}) =>
  expected.chosen[16384] === actual.chosen && expected.saturated === actual.saturated;
