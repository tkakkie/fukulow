import type { Block, Sample } from './blocks.ts';
import type { CensusQuery } from './census.ts';
import { cellId, type Cell } from './plan.ts';
import { median, equalCounters } from './validity.ts';
import type { Tail } from './stage-s-plan.ts';

export type CellRun = {cell: Cell; datum: CensusQuery; cycle: number; phase: 'W1' | 'V' | `S-${Tail}`;
  block: 'P' | 'A' | 'T'; data: Block['result']; wallMs: number};
export const keyOf = (r: CellRun) => `${r.phase}/${r.cycle}/${cellId(r.cell)}/${r.block}`;
const completed = (samples: Sample[]) => samples.flatMap(s => s.outcome === 'completed' && s.ms !== null ? [s.ms] : []);
export const spread = (xs: number[]) => ({min: xs.length ? Math.min(...xs) : null,
  max: xs.length ? Math.max(...xs) : null, median: median(xs)});
export function summarize(runs: CellRun[]) {
  const prod = runs.filter(r => r.block === 'P').sort((a, b) => a.cycle - b.cycle);
  const t = runs.filter(r => r.block === 'T');
  const a = runs.filter(r => r.block === 'A');
  const coldProduction = prod.map(r => r.data.production[0]);
  const warmProduction = prod.flatMap(r => r.data.production.slice(1));
  const cold = completed(coldProduction);
  const warm = completed(warmProduction);
  const coldElapsed = coldProduction.flatMap(sample => sample.ms === null ? [] : [sample.ms]);
  const timeouts = prod.flatMap(r => r.data.production.flatMap((p, i) =>
    p.outcome === 'search_timeout' ? [`${r.cycle}/${i}`] : []));
  const warmOff = prod.flatMap(r => r.data.warmOff.flatMap(s => s.facts ? [s.facts.executionMs] : []));
  const warmOn = prod.flatMap(r => r.data.warmOn?.facts ? [r.data.warmOn.facts.executionMs] : []);
  const facts = prod.map(r => r.data.warmOff.find(s => s.facts)?.facts);
  const recordedFacts = prod.flatMap(r => [...r.data.warmOff, r.data.warmOn].flatMap(s => s?.facts ? [s.facts] : []));
  const timingOn = prod.flatMap(r => r.data.warmOn?.facts ? [r.data.warmOn.facts] : []);
  const counters = facts[0]?.counters;
  return {prod, t, a, cold, warm, timeouts, complete: cold.length + warm.length,
    counters, sameCounters: !!counters && facts.length === 3 && facts.every(f => equalCounters(counters, f?.counters)) &&
      recordedFacts.every(f => equalCounters(counters, f.counters)),
    shape: facts.length === 3 && facts.every(f => f?.eligibleShape) &&
      prod.every(r => [...r.data.warmOff, r.data.warmOn].every(s => s?.facts?.eligibleShape)),
    pair: {warm: warmOff.length === 9 ? median(warmOff) : null, cold: coldElapsed.length === 3 ? median(coldElapsed) : null, timeouts},
    timing: {coldProduction: spread(cold), warmProduction: spread(warm), warmOff: spread(warmOff), warmOn: spread(warmOn),
      planning: spread(prod.flatMap(r => r.data.warmOff.flatMap(s => s.facts ? [s.facts.planningMs] : []))),
      wall: spread(runs.map(r => r.wallMs)),
      cycleWarmOff: prod.map(r => spread(r.data.warmOff.flatMap(s => s.facts ? [s.facts.executionMs] : []))),
      timingOnOverhead: prod.map(r => r.data.warmOn?.facts ? r.data.warmOn.facts.executionMs -
        (median(r.data.warmOff.flatMap(s => s.facts ? [s.facts.executionMs] : [])) ?? r.data.warmOn.facts.executionMs) : null)},
    timingOn,
  };
}
