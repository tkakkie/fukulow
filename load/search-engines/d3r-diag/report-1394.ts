import type { Sample } from './blocks.ts';
import type { ExactnessRecord } from './exactness.ts';
import { cellId, fixtureLimitations, type QueryId } from './plan.ts';
import { summarize, type CellRun } from './records.ts';
import { median } from './validity.ts';
import type { V4Status } from './v4.ts';
import { a1, a2, dominant1394, effectiveness, exact, heapMaterial, material, noRegression,
  recommend, selectionCost, type CandidateVariant } from './verdict-1394.ts';

const difference = (a: number | null | undefined, b: number | null | undefined) =>
  a == null || b == null ? null : a - b;

function selection(samples: Sample[]) {
  const shares = samples.flatMap(sample => {
    const facts = sample.facts;
    const total = facts?.components.selection;
    if (!facts || !total || total <= 0) return [];
    const nodes = facts.nodes.filter(node => node.component === 'selection');
    const seconds = (predicate: (node: typeof nodes[number]) => boolean) =>
      nodes.filter(predicate).reduce((sum, n) => sum + (n.exclusiveMs ?? 0), 0);
    const indexes = nodes.filter(node => node.index === 'message_search_terms_lookup');
    return [{total, index: seconds(node => indexes.includes(node)) / total,
      limit: seconds(node => node.type === 'Limit') / total, aggregate: seconds(node => node.type === 'Aggregate') / total,
      other: seconds(node => !indexes.includes(node) && !['Limit', 'Aggregate'].includes(node.type)) / total,
      descents: indexes.reduce((sum, n) => sum + n.loops, 0), indexTuples: facts.counters.selection,
      heapFetches: indexes.reduce((sum, n) => sum + n.heapFetches, 0)}];
  });
  const share = (part: 'index' | 'limit' | 'aggregate' | 'other') => {
    const fraction = median(shares.map(s => s[part]));
    return fraction === null ? null : {fraction, dominant: dominant1394(fraction)};
  };
  return {ms: median(shares.map(s => s.total)), indexOnlyScan: share('index'), limit: share('limit'), aggregate: share('aggregate'),
    other: share('other'), descents: median(shares.map(s => s.descents)), indexTuples: median(shares.map(s => s.indexTuples)),
    heapFetches: median(shares.map(s => s.heapFetches)), separateIndexAndHeapTime: 'NOT EVALUATED'};
}

export function report1394(runs: CellRun[], controls: ExactnessRecord[], standalone: Record<string, Sample[]>, valid: boolean,
  omittedClasses: readonly QueryId[], v4: V4Status) {
  if (!valid) return {verdict: 'INVALID' as const, fixtureLimitations: fixtureLimitations[1394]};
  const get = (id: string, phase: 'W1' | 'V' = 'W1') => summarize(runs.filter(r => r.phase === phase && cellId(r.cell) === id));
  const d1 = (['T1', 'T2a', 'T2b', 'T3'] as const).map(query => {
    if (omittedClasses.includes(query)) return {query, status: 'excluded by census' as const};
    const v1 = get(`${query}-224-V1`).pair;
    const vf = get(`${query}-224-Vf`).pair;
    const warmMs = difference(v1.warm, vf.warm);
    const coldMs = difference(v1.cold, vf.cold);
    return {query, status: warmMs === null || coldMs === null ? 'missing data' as const : 'measured' as const, warmMs, coldMs,
      material: material(v1, vf)};
  });
  const d2 = ['T1', 'L1'].map(query => {
    const v1 = get(`${query}-224-V1`);
    const vf = get(`${query}-224-Vf`);
    const cold = v1.a.flatMap(run => run.data.cold ? [run.data.cold] : []);
    const warm = v1.prod.flatMap(run => run.data.warmOn ? [run.data.warmOn] : []);
    const s = standalone[query] ?? [];
    const blocks = selectionCost(s.map(sample => ({heap: sample.stats.termHeap.read, index: sample.stats.termIndex.read})));
    const w1Marginal = difference(v1.pair.cold, vf.pair.cold);
    const cloneMarginal = difference(get(`${query}-224-V1`, 'V').pair.cold, get(`${query}-224-Vf`, 'V').pair.cold);
    return {query, warm: selection(warm), cold: selection(cold), blocks,
      heapMaterial: heapMaterial(blocks.heap ?? 0, blocks.index ?? 0, w1Marginal, cloneMarginal),
      coldStandaloneMs: median(s.map(sample => sample.facts?.executionMs ?? 0)),
      warmStandaloneMs: median(v1.a.flatMap(run => run.data.selection?.facts ? [run.data.selection.facts.executionMs] : [])),
      warmMarginalMs: difference(v1.pair.warm, vf.pair.warm), w1Marginal, cloneMarginal};
  });
  const d3d4 = (['V2', 'V3a', 'V3b', 'V4'] as CandidateVariant[]).map(variant => {
    if (variant === 'V4' && v4.status === 'NOT RUN') {
      return {variant, ...v4, eligible: false, effective: false, t1WarmReduction: null};
    }
    const cells = [...new Map(runs.filter(run => run.phase === 'W1' && run.cell.variant === variant)
      .map(run => [cellId(run.cell), run.cell])).values()];
    if (!cells.length) return {variant, eligible: false, effective: false, t1WarmReduction: null, status: 'NOT EVALUATED'};
    const historical = controls.filter(c => c.variant === variant && c.suite === 'A4');
    const censusDiffs = controls.filter(c => c.variant === variant && c.suite === 'census' && c.verdict === 'DIFF');
    const anchorVariant = variant === 'V2' ? 'V1' : variant;
    const anchor = get(`T1-224-${anchorVariant}`);
    const a2Datum = anchor.prod[0]?.datum;
    const checks = {exactness: exact(historical.filter(c => c.verdict === 'OK').length,
      historical.filter(c => c.verdict === 'DIFF').length, censusDiffs.length),
    a1: a1(get(`T4a-224-${anchorVariant}`).complete),
    a2: a2(a2Datum?.chosen[variant === 'V3a' ? 4096 : variant === 'V3b' ? 1024 : 16384] ?? '', anchor.counters),
    a3: cells.every(cell => get(cellId(cell)).sameCounters),
    plan: cells.every(cell => get(cellId(cell)).shape),
    noRegression: cells.every(cell => noRegression(get(cellId({...cell, variant: 'V1'})).pair, get(cellId(cell)).pair))};
    const eligible = Object.values(checks).every(Boolean);
    const effects = (variant === 'V2' ? ['T2a', 'T2b'] : ['T1']).map(query => ({
      query, ...effectiveness(get(`${query}-224-V1`).pair, get(`${query}-224-Vf`).pair, get(`${query}-224-${variant}`).pair),
    }));
    return {variant, eligible, checks, effects, effective: eligible && effects.some(effect => effect.effective),
      t1WarmReduction: variant === 'V2' ? 0 : effects[0].warmReduction};
  });
  const judged = d1.filter(pair => pair.status !== 'excluded by census');
  const anyMaterial = judged.some(pair => pair.material);
  const evaluated = anyMaterial || judged.length > 0 && judged.every(pair => pair.status === 'measured');
  return {d1, d2, d3d4, fixtureLimitations: fixtureLimitations[1394],
    ...(evaluated ? recommend(anyMaterial, d3d4) : {verdict: 'NOT EVALUATED' as const})};
}
