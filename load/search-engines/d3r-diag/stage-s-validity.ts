import type { Counters } from './fixture.ts';
import type { Visibility } from './stats.ts';
import { cycles } from './plan.ts';
import { equalCounters, fingerprintV1 } from './validity.ts';

export function fixtureFingerprint(id: string, observed: (Counters | undefined)[], reported?: Counters | null) {
  const historical = fingerprintV1[id as keyof typeof fingerprintV1];
  const expected = reported ?? historical;
  return !!expected && (!historical || equalCounters(historical, expected)) &&
    matchingCycles(observed, expected);
}

export function matchingCycles(observed: (Counters | undefined)[], expected = observed[0]) {
  return expected !== undefined && observed.length === cycles && observed.every(counters => equalCounters(expected, counters));
}

export function visibleTail(zeroPages: number, observed: Visibility) {
  const appendedPages = observed.pages - zeroPages;
  const notAllVisible = observed.pages - observed.allVisible;
  return appendedPages >= 0 && observed.allVisible >= 0 && notAllVisible >= 0 &&
    Math.abs(notAllVisible - appendedPages) * 100 <= appendedPages;
}

export function sameVacuumCounts(before: Visibility, after: Visibility) {
  return before.vacuum === after.vacuum && before.autovacuum === after.autovacuum &&
    before.statsReset === after.statsReset;
}
