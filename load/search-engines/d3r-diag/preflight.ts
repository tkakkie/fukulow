import assert from 'node:assert/strict';
import type { Census } from './census.ts';
import type { Measurement } from './measurement.ts';
import { cells, type Cell } from './plan.ts';
import { knownDelta } from './stats.ts';
import { variants } from './variants.ts';

export async function preflight(context: Measurement, list: Cell[], census: Census) {
  context.host('preflight');
  const find = (query: string, scope: number, variant: string) => list.find(c =>
    c.query === query && c.scope === scope && c.variant === variant);
  const required = (cell: Cell | undefined, label: string) => {
    assert.ok(cell, `Missing preflight anchor ${label}`);
    return cell;
  };
  const p = new Set<Cell>();
  for (const [query, scope, variant] of [
    ['T1', 224, 'V1'], ['T4a', 224, 'V1'], ['L1', 224, 'V1'], ['T4a', 1, 'V1'],
    ['T1', 224, 'V0'], ['L1', 224, 'V0'],
  ] as const) p.add(required(find(query, scope, variant), `${query}/${scope}/${variant}`));
  for (const variant of variants) {
    const cell = list.find(c => c.variant === variant && c.p1394);
    if (cell) p.add(cell);
    else context.check(`Preflight ${variant} NOT RUN`, true, 'No qualifying timing cell');
  }
  for (const cell of p) {
    const measured = await context.measure(cell, 'P', 1, 'W1');
    if (cell.variant === 'V2') {
      assert.ok(measured);
      context.check('V2 skips term counts for one candidate',
        measured.data.warmOff.every(sample => sample.facts?.counters.selection === 0));
    }
  }
  const a = await context.measure(required(find('T1', 224, 'V1'), 'Block A'), 'A', 1, 'W1');
  assert.ok(a);
  const known = a.data.selection;
  context.check('Warm pg_statio delta matches known standalone selection',
    !!known?.facts && knownDelta(known.stats, known.facts), known?.stats);
  const cold = await context.coldSelection('T1', 1);
  context.check('pg_statio delta matches known standalone selection', !!cold.facts && knownDelta(cold.stats, cold.facts),
    {stats: cold.stats, sharedReads: cold.facts?.sharedReads, sharedHits: cold.facts?.nodes[0]?.hits});
  const long = find('M-L254', 224, 'V1');
  const miss = list.find(cell => cell.query.startsWith('N-') && cell.scope === 224 && cell.variant === 'V1');
  const prep = [long, miss].filter((cell): cell is Cell => !!cell);
  if (!long || !miss) context.check('Preflight long or N class NOT RUN', true, census.empty);
  for (const cell of prep) {
    await context.measure(cell, 'P', 1, 'W1');
    await context.measure(cell, 'T', 1, 'W1');
  }
  if (!prep.length) await context.measure(required(find('L1', 224, 'V1'), 'Block T anchor'), 'T', 1, 'W1');
  context.check('Variant inventory matches planned matrix', variants.every(variant =>
    list.some(cell => cell.variant === variant) || variant === 'V4' || cells().some(cell =>
      cell.variant === variant && census.empty.includes(cell.query))));
}
