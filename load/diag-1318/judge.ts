import assert from 'node:assert/strict';
import { median } from '../search-engines/d3r-diag/validity.ts';
import { anchorIds } from '../search-engines/d3r-diag/stage-s-plan.ts';
import { limits, rates, schedule, seconds, targetTerms, termsTolerance, type Candidate, type Window } from './plan.ts';
import { searchGain, type loadStageS } from './search.ts';

export type Result = Window & {
  accepted: number; acceptedInWindow: number; dropped: number; p50: number; p95: number; p99: number; rowsPerSend: number;
  wal: number; amortizedWal: number; closingWal: number; io: number; cpu: number;
  duty: number; indexScans: number[]; tail: number;
};
type Metrics = Pick<Result, 'acceptedInWindow' | 'dropped' | 'p95' | 'p99' | 'wal' | 'amortizedWal' | 'closingWal' | 'io' | 'cpu' | 'duty' | 'tail'>;
const criteriaKeys = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6'] as const;

export function checkWindow(row: Result, duration = seconds[row.rate] as number) {
  for (const key of ['accepted', 'acceptedInWindow', 'dropped', 'p50', 'p95', 'p99', 'rowsPerSend', 'wal', 'amortizedWal',
    'closingWal', 'io', 'cpu', 'duty', 'tail'] as const)
    assert.ok(Number.isFinite(row[key]) && row[key] >= 0, `unreadable ${key}`);
  const offered = row.rate * duration;
  // The k6 executor can schedule one extra iteration at the duration boundary.
  assert.ok(Number.isSafeInteger(row.accepted) && Number.isSafeInteger(row.acceptedInWindow) && Number.isSafeInteger(row.dropped) &&
    row.accepted > 0 && row.acceptedInWindow <= row.accepted && row.accepted + row.dropped <= offered + 1 &&
    row.p50 <= row.p95 && row.p95 <= row.p99 && row.wal > 0 && row.amortizedWal > 0 &&
    row.io > 0 && row.cpu > 0 && row.duty <= 1 && Array.isArray(row.indexScans) &&
    row.indexScans.every(value => Number.isSafeInteger(value) && value >= 0), 'invalid window metrics');
  assert.ok(row.rowsPerSend >= targetTerms * (1 - termsTolerance) && row.rowsPerSend <= targetTerms * (1 + termsTolerance), 'rows per Send outside 297 ± 10%');
  if (row.arm === 'D0') assert.ok(row.acceptedInWindow >= limits.accepted * offered, 'D0 did not sustain offered rate');
}

export function baselineSpread(a: Result, b: Result) {
  const spread = (x: number, y: number) => Math.abs(x - y) / ((x + y) / 2);
  assert.ok(spread(a.acceptedInWindow, b.acceptedInWindow) <= limits.tpsSpread, 'D0 TPS repeat spread');
  assert.ok(spread(a.wal, b.wal) <= limits.walSpread, 'D0 WAL per Send repeat spread');
}

function metrics(rows: Result[]): Metrics {
  const med = (key: keyof Metrics) => median(rows.map(row => row[key]))!;
  return {acceptedInWindow: med('acceptedInWindow'), dropped: med('dropped'), p95: med('p95'), p99: med('p99'), wal: med('wal'),
    amortizedWal: med('amortizedWal'), closingWal: med('closingWal'), io: med('io'), cpu: med('cpu'), duty: med('duty'), tail: med('tail')};
}

const percent = (ratio: number) => Math.round(ratio * 100);
const atMost = (value: number, baseline: number, ratio: number) => value <= baseline * percent(ratio) / 100;

export function costs(b: Metrics, c: Metrics, offered: number, indexScans: number[]) {
  return {
    C1: c.acceptedInWindow * 100 >= percent(limits.accepted) * b.acceptedInWindow &&
      (c.dropped - b.dropped) * 1000 <= Math.round(limits.dropped * 1000) * offered,
    C2: atMost(c.p95 - limits.p95Ms, b.p95, limits.p95) && atMost(c.p99 - limits.p99Ms, b.p99, limits.p99),
    C3: atMost(c.wal, b.wal, limits.wal) && atMost(c.amortizedWal, b.amortizedWal, limits.amortizedWal),
    C4: atMost(c.io, b.io, limits.io),
    C5: atMost(c.cpu, b.cpu, limits.cpu),
    C6: c.duty <= limits.duty && indexScans.every(value => value === 0),
  };
}
type Cost = ReturnType<typeof costs>;
const passes = (cost: Cost) => criteriaKeys.every(key => cost[key]);
export const needsD1b = (d1a: Cost[]) => d1a.length === rates.length &&
  d1a.every(row => row.C1 && row.C2) && d1a.some(row => !passes(row));

export function compare(windows: Result[], extra: boolean) {
  const order = [...schedule(), ...(extra ? schedule(true) : [])];
  assert.deepEqual(windows.map(({rate, arm, repeat}) => ({rate, arm, repeat})), order, 'missing, duplicate, or out-of-order window');
  windows.forEach(row => checkWindow(row));
  const arms: Candidate[] = extra ? ['D1a', 'D2', 'D1b'] : ['D1a', 'D2'];
  return rates.map(rate => {
    const of = (arm: Window['arm']) => windows.filter(row => row.rate === rate && row.arm === arm);
    const baselineRows = of('D0');
    baselineSpread(baselineRows[0], baselineRows[1]);
    const base = metrics(baselineRows);
    const candidates = arms.map(arm => {
      const rows = of(arm);
      const value = metrics(rows);
      const cost = costs(base, value, rate * seconds[rate], rows.flatMap(row => row.indexScans));
      return {arm, value, cost};
    });
    return {rate, base, candidates};
  });
}
type Comparison = ReturnType<typeof compare>;
const simpler: Candidate[] = ['D1b', 'D1a', 'D2'];

export function walWinners(comparison: Comparison, eligible: Candidate[]) {
  return comparison.map(({rate, candidates}) => {
    const contenders = candidates.filter(row => eligible.includes(row.arm));
    const a = contenders.find(row => row.arm === 'D1a');
    const allowed = contenders.filter(row => row.arm !== 'D2' || !a || atMost(row.value.closingWal, a.value.closingWal, limits.closingWal));
    const minimum = Math.min(...allowed.map(row => row.value.amortizedWal));
    const arm = simpler.find(arm => allowed.some(row => row.arm === arm && atMost(row.value.amortizedWal, minimum, 1 + limits.walTie)));
    return {rate, arm};
  });
}

export function choose(comparison: Comparison, eligible: Candidate[]) {
  const winners = walWinners(comparison, eligible);
  return winners.length === rates.length && rates.every(rate => winners.some(row => row.rate === rate)) &&
    winners[0].arm && winners.every(value => value.arm === winners[0].arm) ? winners[0].arm : 'NOT DECIDABLE';
}

export function decide(comparison: Comparison, stageS: ReturnType<typeof loadStageS>) {
  const defaultGain = comparison.map(({rate, base}) => ({rate, cells: stageS.map(cell => ({
    cell: cell.cell, gain: searchGain(cell, base.tail, 0),
  }))}));
  if (defaultGain.every(row => row.cells.every(cell => cell.gain === 'NOT MATERIAL')))
    return {recommendation: 'R2', defaultGain};
  const gains = comparison[0].candidates.map(({arm}) => ({
    arm, rates: comparison.map(({rate, base, candidates}) => {
      const row = candidates.find(candidate => candidate.arm === arm)!;
      return {rate, ...row, halved: row.value.tail <= limits.tail * base.tail,
        anchors: stageS.filter(cell => anchorIds.includes(cell.cell)).map(cell => ({
          cell: cell.cell, gain: searchGain(cell, base.tail, row.value.tail),
        }))};
    }),
  }));
  const passing = gains.filter(row => row.rates.every(rate => passes(rate.cost)));
  if (!passing.length) {
    const lowestWalWithGain = rates.map(rate => {
      const choices = gains.flatMap(row => row.rates.filter(point => point.rate === rate &&
        point.anchors.some(anchor => anchor.gain === 'MATERIAL')));
      return {rate, point: choices.toSorted((a, b) => a.value.amortizedWal - b.value.amortizedWal)[0] ?? null};
    });
    return {recommendation: 'R3', defaultGain, gains, lowestWalWithGain};
  }
  const eligible = passing.filter(row => row.rates.every(rate =>
    rate.halved && rate.anchors.some(anchor => anchor.gain === 'MATERIAL'))).map(row => row.arm);
  const uncertain = passing.filter(row => !eligible.includes(row.arm) && row.rates.every(rate =>
    rate.halved && rate.anchors.some(anchor => anchor.gain !== 'NOT MATERIAL'))).map(row => row.arm);
  const possible = uncertain.reduce<Candidate[][]>((sets, arm) => [...sets, ...sets.map(set => [...set, arm])], [eligible]);
  const choices = possible.map(set => set.length ? choose(comparison, set) : 'DO NOT ADOPT');
  const winner = choices.every(choice => choice === choices[0]) ? choices[0] : 'NOT DECIDABLE';
  return {recommendation: winner, eligible, defaultGain, gains, walWinners: walWinners(comparison, eligible)};
}
