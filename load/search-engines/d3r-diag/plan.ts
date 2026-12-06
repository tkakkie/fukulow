import assert from 'node:assert/strict';
import { drivingCandidates, pageSize } from '../d3r/path.ts';
import { buildPages, type Variant, variants } from './variants.ts';

export const seed = 1394;
export const cycles = 3;
export const scopes = [1, 20, 224] as const;
export type Scope = typeof scopes[number];
export const levels = [2, 8, 16, 29, 60, 120, 254] as const;
export const typical = ['T1', 'T2a', 'T2b', 'T3', 'T4a', 'T4b', 'T4c', 'L1'] as const;
export const margin = ['T1', 'M-L8', 'M-L16', 'L1', 'M-L60', 'M-L120', 'M-L254',
  'N-L8', 'N-L29', 'N-L120'] as const;
const fixtureLimitation = 'not representable on the W1 fixture; not verified safe';
export const fixtureLimitations = {
  1394: {T5: fixtureLimitation},
  1395: {'R-L16': fixtureLimitation, 'R-L120': fixtureLimitation},
} as const;
export type QueryId = typeof typical[number] | typeof margin[number];
export const anchors = {T1: '開発 API', T2a: 'api', T2b: '開発', T4a: '開発 ticket42',
  L1: 'ProjectAlpha42 buildStatus deployment'} as const;
export const planHashes = {
  1394: '954b283ec7e33be5b518be90818a74e443bd720d9e140f835b9f5b6573c8659e',
  1395: 'd7bbacfdadb3ab95acca3db670dd41b4aedb38f5e65ea2dcb79775ea6b36b9c3',
};

export type Cell = { query: QueryId; scope: Scope; variant: Variant; p1394: boolean; t1395: boolean; a: boolean };
export const cellId = (cell: Pick<Cell, 'query' | 'scope' | 'variant'>) => `${cell.query}-${cell.scope}-${cell.variant}`;
const present = <T>(values: readonly T[], value: unknown) => values.includes(value as T);

export function cells() {
  const list = new Map<string, Cell>();
  function add(query: QueryId, scope: Scope, variant: Variant, from1394: boolean) {
    const key = cellId({query, scope, variant});
    const previous = list.get(key);
    list.set(key, {query, scope, variant, p1394: from1394 || !!previous?.p1394,
      t1395: !from1394 || !!previous?.t1395,
      a: from1394 && scope === 224 && ['V1', 'Vf'].includes(variant) &&
        ['T1', 'T4a', 'L1'].includes(query) || !!previous?.a});
  }
  for (const query of typical) {
    const scoped = query === 'T1' ? scopes : query === 'T4a' ? [1, 224] as const : [224] as const;
    for (const scope of scoped) {
      add(query, scope, 'V1', true);
      add(query, scope, 'Vf', true);
      if (query === 'T2a' || query === 'T2b') add(query, scope, 'V2', true);
      else for (const variant of ['V3a', 'V3b', 'V4'] as const) add(query, scope, variant, true);
      if (scope === 224 && present(['T1', 'L1'], query)) add(query, scope, 'V0', true);
    }
  }
  for (const query of margin) {
    add(query, 224, 'V1', false);
    if (present(['T1', 'L1', 'M-L120', 'M-L254'], query)) add(query, 224, 'Vf', false);
    if (present(['L1', 'N-L29', 'M-L120'], query)) {
      add(query, 1, 'V1', false);
      add(query, 20, 'V1', false);
    }
  }
  return [...list.values()];
}

export function order<T>(list: readonly T[], count = cycles, initial = seed) {
  let state = initial >>> 0;
  return Array.from({length: count}, () => {
    const shuffled = [...list];
    for (let i = shuffled.length - 1; i > 0; i--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const j = Math.floor(state / 2 ** 32 * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
  });
}

export const coldSelection = ['T1', 'L1'] as const;
export const cloneCells = cells().filter(c => c.a && c.query !== 'T4a');
export const cloneOrder = order(cloneCells);
export function schedule(list: Cell[]) {
  const entries = list.map(cell => ({kind: 'cell' as const, cell}));
  const beforeT5 = list.filter(cell => ['T1', 'T2a', 'T2b', 'T3'].includes(cell.query)).length;
  // Shuffle the retired cells' empty slots to preserve the relative order from rev 1.
  const slots = [...entries.slice(0, beforeT5), ...Array<undefined>(5).fill(undefined),
    ...entries.slice(beforeT5), undefined, undefined,
    ...coldSelection.map(query => ({kind: 'selection' as const, query}))];
  return order(slots).map(cycle => cycle.filter(entry => entry !== undefined));
}

export function checkPlan() {
  assert.equal(process.version, 'v26.13.1');
  assert.equal(pageSize, 20);
  assert.equal(drivingCandidates(['projectalpha42', 'buildstatus', 'deployment']).length, 8);
  assert.deepEqual(Object.keys(buildPages()), variants);
  const list = cells();
  assert.equal(list.filter(c => c.p1394).length, 53);
  assert.equal(list.filter(c => c.t1395).length, 20);
  assert.equal(list.filter(c => c.p1394 && c.t1395).length, 4);
  assert.equal(list.filter(c => c.a).length, 6);
  const permutations = schedule(list);
  for (const cycle of permutations) {
    assert.equal(cycle.length, 71);
    assert.equal(new Set(cycle.map(e => e.kind === 'cell' ? cellId(e.cell) : e.query)).size, 71);
  }
  return {label: 'DIAGNOSTIC', planHashes, seed, cycles, cells: list, permutations, cloneOrder,
    aliases: {'M-L2': 'T1', 'M-L29': 'L1'}, duration: '6–7 h combined, about 1 h extra for optional Phase V',
    coldRestartsPerCycle: {P: list.length, A: 6, T: 20, selection: coldSelection.length},
    historicalInputs: ['PR 1319 exactness scopes', '66 A4 controls',
      'T1 V0 fingerprint from 2026-12-02', 'L1 V0 fingerprint from #1320 (2026-12-04)', '#1320 image and settings']};
}
