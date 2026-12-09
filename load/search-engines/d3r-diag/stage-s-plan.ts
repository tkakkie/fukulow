import assert from 'node:assert/strict';
import { cellId, cells, checkPlan, cycles, order, planHashes, seed } from './plan.ts';

export const tails = [0, 3_000, 18_000, 116_000] as const;
export type Tail = typeof tails[number];
export const fixtureTail = 18_000;
export const anchorIds = ['T1-224-V1', 'L1-224-V1', 'T4a-224-V1'];
export type RiskRow = {cell: string; risk: string};

export function stageSCells(rows: RiskRow[]) {
  const byId = new Map(cells().map(cell => [cellId(cell), cell]));
  const ids = new Set(anchorIds);
  const seen = new Set<string>();
  for (const row of rows) {
    const cell = byId.get(row.cell);
    assert.ok(cell?.t1395 && !seen.has(row.cell), 'Unexpected or duplicate #1395 cell: ' + row.cell);
    assert.ok(['SAFE', 'AT RISK', 'OUT'].includes(row.risk), 'Missing #1395 risk classification: ' + row.cell);
    seen.add(row.cell);
    if (row.risk !== 'SAFE') ids.add(cellId({...cell, variant: 'V1'}));
  }
  return [...ids].map(id => {
    const cell = byId.get(id);
    assert.ok(cell);
    return {...cell, a: true, p1394: false};
  });
}

export function stageSOrder(rows: RiskRow[]) {
  return order(stageSCells(rows));
}

export function stageSPlan() {
  checkPlan();
  return {label: 'DIAGNOSTIC', stage: 'Stage S', planHashes, seed, cycles, tails,
    fixtureTail: {sends: fixtureTail, source: 'existing #1394/#1395 artifacts'},
    clone: 'CREATE DATABASE TEMPLATE STRATEGY FILE_COPY, then VACUUM message_search_terms',
    capacity: '1.5 × database bytes + 50 GB', blocks: ['P', 'A'], anchorOrder: stageSOrder([]),
    additionalCells: 'V1 at the query and scope of every AT RISK or OUT row in the #1395 report'};
}
