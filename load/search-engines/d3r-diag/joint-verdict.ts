import { criteria, productionPerCycle } from './joint-criteria.ts';
import { candidates, hasAbsence, type Candidate } from './joint-pages.ts';
import { matches, misses, pairId, pairs, quartet } from './joint-plan.ts';
import { median } from './validity.ts';

export type Gate = 'PASS' | 'FAIL' | 'NOT DECIDABLE';
export type Timed = {ms: number; censored: boolean};
export type Timings = {cold: Timed[]; warm: Timed[]; production: Timed[]};
const modes = ['warm', 'cold'] as const;
const pass = (yes: boolean): Gate => yes ? 'PASS' : 'FAIL';
export const any = (gates: Gate[]): Gate => gates.includes('PASS') ? 'PASS'
  : gates.includes('NOT DECIDABLE') ? 'NOT DECIDABLE' : 'FAIL';
export const all = (gates: Gate[]): Gate => gates.includes('FAIL') ? 'FAIL'
  : gates.includes('NOT DECIDABLE') ? 'NOT DECIDABLE' : 'PASS';
const censored = (series: Timed[]) => series.some(x => x.censored);
// Integer nanoseconds preserve the inclusive cutoffs for decimal psql and EXPLAIN times.
const ns = (ms: number) => Math.round(ms * 1_000_000);
const mid = (series: Timed[]) => median(series.map(x => ns(x.ms)))!;

export function material(v1: Timed[], vf: Timed[], mode: typeof modes[number]): Gate {
  if (censored(vf)) return 'NOT DECIDABLE';
  const forced = mid(vf);
  const overhead = mid(v1) - forced;
  if (overhead >= ns(criteria.d1.floorMs[mode]) && overhead * 100 >= criteria.d1.percent * forced) return 'PASS';
  return censored(v1) ? 'NOT DECIDABLE' : 'FAIL';
}

export function recovers(v1: Timed[], vf: Timed[], candidate: Timed[]): Gate {
  if ([v1, vf, candidate].some(censored)) return 'NOT DECIDABLE';
  const baseline = mid(v1);
  const overhead = baseline - mid(vf);
  return pass(overhead > 0 && (baseline - mid(candidate)) * 100 >= overhead * criteria.d4.percent);
}

export function risk({cold, production}: Timings) {
  if (censored(production) || cold.some(x => x.ms >= criteria.risk.coldOutMs)) return 'OUT';
  if (cold.some(x => x.ms >= criteria.risk.coldAtRiskMs) ||
      production.some((x, i) => i % productionPerCycle !== 0 && x.ms >= criteria.risk.warmAtRiskMs)) return 'AT RISK';
  return 'SAFE';
}

const riskOrder = ['SAFE', 'AT RISK', 'OUT'];
export function regression(v1: Timings, candidate: Timings) {
  const worseClass = riskOrder.indexOf(risk(candidate)) > riskOrder.indexOf(risk(v1));
  const newTimeouts = candidate.production.flatMap((x, i) => x.censored && !v1.production[i].censored
    ? [{cycle: Math.floor(i / productionPerCycle) + 1, position: i % productionPerCycle}] : []);
  const within = (mode: typeof modes[number]) => mid(candidate[mode]) * 100 <=
    criteria.d3.percentOfV1 * mid(v1[mode]) + ns(criteria.d3.slackMs[mode]) * 100;
  const cold = pass(within('cold'));
  const warm = !censored(candidate.warm) && within('warm') ? 'PASS'
    : censored(v1.warm) ? 'NOT DECIDABLE' : 'FAIL';
  return {status: all([pass(!worseClass && !newTimeouts.length), cold, warm]), worseClass, newTimeouts, cold, warm};
}

type Leak = {short?: Partial<Record<Candidate, Gate>>; long?: Partial<Record<Candidate, Gate>>};
export type Evidence = {timings: Record<string, Timings>; eligibility: Record<Candidate, Gate>;
  empty: Record<'V2+absence' | 'Full', boolean>; leak: Leak};

export function judgeJoint({timings, eligibility, empty, leak}: Evidence) {
  const d1Comparisons = quartet.map(query => ({query, modes: Object.fromEntries(modes.map(mode =>
    [mode, material(timings[`${query}-224-V1`][mode], timings[`${query}-224-Vf`][mode], mode)]))}));
  const d1 = any(d1Comparisons.flatMap(query => Object.values(query.modes)));
  const results = candidates.map(arm => {
    const d4Queries = criteria.d4.queries.map(query => {
      const comparisons = modes.map(mode => [mode, recovers(timings[`${query}-224-V1`][mode],
        timings[`${query}-224-Vf`][mode], timings[`${query}-224-${arm}`][mode])] as const);
      return {query, modes: Object.fromEntries(comparisons), status: all(comparisons.map(([, gate]) => gate))};
    });
    const recovery = any(d4Queries.map(query => query.status));
    const d4 = all([eligibility[arm], recovery]);
    const d3Cells = pairs.map(cell => ({cell, ...regression(timings[`${pairId(cell)}-V1`], timings[`${pairId(cell)}-${arm}`])}));
    const d3 = all(d3Cells.map(cell => cell.status));
    const safe = (id: string) => risk(timings[`${id}-${arm}`]) === 'SAFE';
    const safeMisses = misses.every(cell => safe(pairId(cell)));
    const margins = arm === 'Full' ? matches.map(pairId).filter(id => safe(id) &&
      risk(timings[`${id}-V1`]) !== 'SAFE' && risk(timings[`${id}-V2+absence`]) !== 'SAFE') : [];
    const missGate = arm === 'V2' ? null : pass(safeMisses && empty[arm]);
    const matchGate = arm === 'Full' ? pass(margins.length > 0) : null;
    const short = leak.short?.[arm] ?? 'NOT DECIDABLE';
    const long = hasAbsence(arm) ? leak.long?.[arm] ?? 'NOT DECIDABLE' : null;
    const status = all([eligibility[arm], d1, d3, d4, missGate ?? 'PASS', matchGate ?? 'PASS', short, long ?? 'PASS']);
    return {arm, status, eligibility: eligibility[arm], d3, d3Cells, d4, d4Queries, missGate, matchGate, margins, short, long};
  });
  const standaloneD4 = results[0].d4;
  const arms = results.map(result => ({...result, status: d1 === 'FAIL' || standaloneD4 === 'FAIL' ? 'FAIL' as const
    : standaloneD4 === 'NOT DECIDABLE' ? standaloneD4 : result.status}));
  const selected = [...arms].reverse().find(result => result.status === 'PASS')?.arm ?? 'V1';
  const gapClosed = [...matches, ...misses].every(cell => risk(timings[`${pairId(cell)}-${selected}`]) === 'SAFE');
  return {d1, d1Comparisons, standaloneD4, arms, selected, gapClosed,
    t1Overhead: 'OPEN', classes: Object.fromEntries(Object.entries(timings).map(([id, times]) => [id, risk(times)]))};
}
