import { cellId, fixtureLimitations, margin, scopes } from './plan.ts';
import { summarize, spread, type CellRun } from './records.ts';
import { median } from './validity.ts';
import { attribution, earliest, linearFit, marginal, risk } from './verdict-1395.ts';

const labels: Record<string, string> = {T1: 'M-L2', L1: 'M-L29'};

export function report1395(runs: CellRun[], valid: boolean) {
  const list = [...new Map(runs.filter(run => run.phase === 'W1' && run.cell.t1395 &&
    margin.some(query => query === run.cell.query))
    .map(run => [cellId(run.cell), run.cell])).values()];
  const tables = list.map(cell => {
    const runsForCell = runs.filter(run => run.phase === 'W1' && cellId(run.cell) === cellId(cell));
    const summary = summarize(runsForCell);
    const datum = runsForCell[0].datum;
    const coldFacts = summary.t.flatMap(run => run.data.cold?.facts ? [run.data.cold.facts] : []);
    const warmOff = summary.t.flatMap(run => run.data.warmOff.flatMap(s => s.facts ? [s.facts.executionMs] : []));
    const warmOn = summary.t.flatMap(run => run.data.warmOn?.facts ? [run.data.warmOn.facts.executionMs] : []);
    const coldExec = median(coldFacts.map(f => f.executionMs));
    const components = coldFacts[0]?.components;
    const shares = coldExec && components && coldFacts.length === 3 ? Object.fromEntries([
      ...Object.keys(components).map(key => [key, (median(coldFacts.map(f => f.components[key as keyof typeof components])) ?? 0) / coldExec]),
      ['fallback', (median(coldFacts.map(f => f.fallbackMs)) ?? 0) / coldExec],
      ['planning', (median(coldFacts.map(f => f.planningMs)) ?? 0) / coldExec],
    ]) : undefined;
    const result = valid ? risk(summary.cold, summary.warm, summary.timeouts.length > 0) : 'NOT EVALUATED' as const;
    return {cell: cellId(cell), label: labels[cell.query] ?? cell.query, scope: cell.scope, variant: cell.variant,
      gramTotal: datum.grams.length, saturated: datum.saturated, chosen: datum.chosen[16384],
      chosenCount: datum.counts[datum.chosen[16384]], expectedMatches: datum.matches,
      counters: coldFacts[0]?.counters ?? summary.counters, blocksRead: median(coldFacts.map(f => f.sharedReads)),
      readBlocks: summary.t.map(run => run.data.cold?.stats), timing: summary.timing,
      tCold: spread(coldFacts.map(f => f.executionMs)), tWarmOff: spread(warmOff), tWarmOn: spread(warmOn),
      tTimingOnOverhead: summary.t.map(run => {
        const off = median(run.data.warmOff.flatMap(s => s.facts ? [s.facts.executionMs] : []));
        const on = run.data.warmOn?.facts?.executionMs;
        return off === null || on === undefined ? null : on - off;
      }), guard: summary.t.filter(r => r.data.cold?.outcome === '> 60 s').map(r => r.cycle),
      risk: result, shares, attribution: result === 'OUT' || result === 'AT RISK' ? shares ? attribution(shares) : 'NOT EVALUATED' : null};
  });
  const primary = tables.filter(row => row.variant === 'V1');
  const margins = tables.filter(row => row.variant === 'Vf').map(oracle => {
    const base = primary.find(row => row.label === oracle.label && row.scope === oracle.scope);
    const a = base?.timing.coldProduction.median;
    const b = oracle.timing.coldProduction.median;
    return {label: oracle.label, from: base?.risk, to: oracle.risk, changed: valid && base?.risk !== oracle.risk,
      marginal: valid && a != null && b !== null ? marginal(a, b) : 'NOT EVALUATED'};
  });
  const points = (x: (row: typeof tables[number]) => number | null) => primary.flatMap(row => {
    const input = x(row);
    const y = row.timing.coldProduction.median;
    return input === null || y === null ? [] : [{x: input, y}];
  });
  return {verdict: valid ? 'DIAGNOSTIC' : 'INVALID', tables, margins, fixtureLimitations: fixtureLimitations[1395],
    matching: valid ? scopes.map(scope => ({scope, ...earliest(primary.flatMap(row => {
      if (row.scope !== scope || !row.label.startsWith('M-') || row.risk === 'NOT EVALUATED') return [];
      return [{level: row.gramTotal, risk: row.risk}];
    }))})) : 'NOT EVALUATED',
    nearMissAndRare: primary.filter(row => row.label.startsWith('N-')).map(({label, scope, risk}) => ({label, scope, risk})),
    fits: {blocksRead: linearFit(points(row => row.blocksRead)),
      probesAndSelection: linearFit(points(row => row.counters ? row.counters.probes + row.counters.selection : null))},
    limits: 'Query frequencies are fixture-specific. The production VPS uses different storage. This run has no concurrent load.'};
}
