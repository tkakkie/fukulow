import type { Sample } from './blocks.ts';
import type { Counters } from './fixture.ts';
import type { Visibility } from './stats.ts';
import { cycles } from './plan.ts';
import type { Tail } from './stage-s-plan.ts';
import { equalCounters, fingerprintV1 } from './validity.ts';

type FixtureSample = {outcome: Sample['outcome']; counters?: Counters};

export function fixtureFingerprint(id: string, block: 'A' | 'T', observed: (FixtureSample | undefined)[],
  reported?: Counters | null) {
  const historical = fingerprintV1[id as keyof typeof fingerprintV1];
  const expected = block === 'T' ? reported : reported ?? historical;
  return observed.length === cycles && (!historical || !reported || equalCounters(historical, reported)) &&
    observed.every(sample => {
      if (block === 'T' && sample?.outcome === '> 60 s') return sample.counters === undefined;
      return sample?.outcome === 'completed' && !!expected && equalCounters(expected, sample.counters);
    });
}

export function matchingCycles(observed: (Counters | undefined)[]) {
  const expected = observed[0];
  return expected !== undefined && observed.length === cycles && observed.every(counters => equalCounters(expected, counters));
}

export function visibleTail(tail: Tail, zeroPages: number, observed: Visibility) {
  const appendedPages = observed.pages - zeroPages;
  const notAllVisible = observed.pages - observed.allVisible;
  return appendedPages >= (tail > 0 ? 1 : 0) && observed.allVisible >= 0 && notAllVisible >= 0 &&
    Math.abs(notAllVisible - appendedPages) * 100 <= appendedPages;
}

export function sameVacuumCounts(before: Visibility, after: Visibility) {
  return before.vacuum === after.vacuum && before.autovacuum === after.autovacuum &&
    before.statsReset === after.statsReset;
}
