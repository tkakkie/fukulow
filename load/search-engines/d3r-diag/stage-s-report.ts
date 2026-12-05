import { cellId, cycles, type Cell } from './plan.ts';
import { spread, summarize, type CellRun } from './records.ts';
import { fixtureTail, tails, type Tail } from './stage-s-plan.ts';
import { median } from './validity.ts';
import { risk, type Risk } from './verdict-1395.ts';

type Timing = {coldMs: number | null; warmMs: number | null};
type Point = {tail: Tail; gain: Timing};
export type DecisionTails = {T_D0: number; T_candidate: number};
const difference = (value: number | null, base: number | null) => value === null || base === null ? null : value - base;

function slope(left: Point, right: Point) {
  const perSend = (a: number | null, b: number | null) => a === null || b === null ? null : (b - a) / (right.tail - left.tail);
  return {coldMs: perSend(left.gain.coldMs, right.gain.coldMs), warmMs: perSend(left.gain.warmMs, right.gain.warmMs)};
}

export function interpolateGain(points: readonly Point[], tail: number): Timing | 'NOT DECIDABLE' {
  const exact = points.find(point => point.tail === tail);
  if (exact) return exact.gain;
  const high = points.findIndex(point => point.tail > tail);
  if (high < 1 || !Number.isFinite(tail)) return 'NOT DECIDABLE';
  const left = points[high - 1];
  const perSend = slope(left, points[high]);
  const interpolate = (start: number | null, rate: number | null) =>
    start === null || rate === null ? null : start + rate * (tail - left.tail);
  return {coldMs: interpolate(left.gain.coldMs, perSend.coldMs), warmMs: interpolate(left.gain.warmMs, perSend.warmMs)};
}

export function materialGain(from: Timing & {risk: Risk}, to: Timing & {risk: Risk}) {
  const clears = (base: number | null, improved: number | null, floor: number) =>
    base === null || improved === null ? null : base - improved >= Math.max(floor, 0.1 * base);
  const cold = clears(from.coldMs, to.coldMs, 50);
  const warm = clears(from.warmMs, to.warmMs, 5);
  const riskChange = from.risk !== 'SAFE' && to.risk === 'SAFE';
  const result = cold || warm || riskChange ? 'MATERIAL' : cold === null || warm === null ? 'NOT DECIDABLE' : 'NOT MATERIAL';
  return {result, cold, warm, riskChange};
}

export function evaluateR1(results: ReturnType<typeof materialGain>['result'][]) {
  if (results.includes('MATERIAL')) return 'DO NOT EARLY REJECT';
  if (!results.length || results.includes('NOT DECIDABLE')) return 'NOT DECIDABLE';
  return 'EARLY REJECT D';
}

function metrics(runs: CellRun[]) {
  const summary = summarize(runs);
  const warmByCycle = summary.prod.flatMap(run => {
    const warm = run.data.production.slice(1);
    const completed = warm.flatMap(sample => sample.outcome === 'completed' && sample.ms !== null ? [sample.ms] : []);
    return completed.length === 3 ? [median(completed)!] : [];
  });
  const diagnostics = (summary.a.length ? summary.a : summary.t).map(run => {
    const sample = run.data.cold;
    return {cycle: run.cycle, termHeapFetches: sample?.facts?.nodes
      .filter(node => node.index === 'message_search_terms_lookup')
      .reduce((sum, node) => sum + node.heapFetches, 0),
    pgStatio: sample?.stats, ioReadMs: sample?.facts?.ioReadMs, explainMs: sample?.facts?.executionMs,
    counters: sample?.facts?.counters};
  });
  return {coldMs: summary.cold.length === cycles ? median(summary.cold) : null,
    warmMs: warmByCycle.length === cycles ? median(warmByCycle) : null,
    coldProduction: summary.timing.coldProduction, warmSamples: spread(summary.warm),
    timeouts: summary.timeouts, risk: risk(summary.cold, summary.warm, !!summary.timeouts.length), diagnostics};
}

export function stageSReport(cells: Cell[], measured: CellRun[], baseline: ReadonlyMap<string, CellRun[]>,
  decisionTails?: DecisionTails) {
  const rows = cells.map(cell => {
    const id = cellId(cell);
    const samples = measured.filter(record => cellId(record.cell) === id);
    const zero = metrics(samples.filter(record => record.phase === 'S-0'));
    const levels = tails.map(tail => {
      const level = metrics(samples.filter(record => record.phase === `S-${tail}`));
      return {tail, ...level, gain: {coldMs: difference(level.coldMs, zero.coldMs),
        warmMs: difference(level.warmMs, zero.warmMs)}, material: tail === 0 ? null : materialGain(level, zero)};
    });
    const interpolation = levels.slice(1).map((right, index) => ({
      from: levels[index].tail, to: right.tail, slopeMsPerSend: slope(levels[index], right),
    }));
    const decisionGains = decisionTails && {
      T_D0: interpolateGain(levels, decisionTails.T_D0),
      T_candidate: interpolateGain(levels, decisionTails.T_candidate),
    };
    return {cell: id, levels, interpolation, decisionGains,
      fixtureReference: {tail: fixtureTail, ...metrics(baseline.get(id) ?? [])}};
  });
  const r1 = evaluateR1(rows.flatMap(row => row.levels.flatMap(level => level.material ? [level.material.result] : [])));
  return {label: 'DIAGNOSTIC', status: 'completed', evidence: false, cells: rows,
    decisionTails: decisionTails ?? 'decision tails not given',
    interpolation: 'Linear between the four measured clone levels. Outside the measured range is NOT DECIDABLE.',
    r1, recommendation: r1 === 'EARLY REJECT D' ? 'do nothing' : null};
}
