import { createHash } from 'node:crypto';
import { cycles, order, planHashes, seed, type QueryId, type Scope } from './plan.ts';
import { candidates, jointPages, type Arm } from './joint-pages.ts';

export const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export const quartet = ['T1', 'T2a', 'T2b', 'T3'] as const;
const matching = ['L1', 'M-L8', 'M-L16', 'M-L60', 'M-L120', 'M-L254'] as const;
const wide = [...quartet, 'T4a', 'T4b', 'T4c', ...matching, 'N-L8', 'N-L29', 'N-L120'] as const;
const narrow = ['T1', 'L1', 'M-L120', 'N-L29'] as const;
type QueryCell = {query: QueryId; scope: Scope};
export type JointCell = QueryCell & {variant: Arm; p1394: boolean};
export const pairId = ({query, scope}: QueryCell) => `${query}-${scope}`;
export const jointId = (cell: JointCell) => `${pairId(cell)}-${cell.variant}`;
const scoped = (scope: Scope, queries: readonly QueryId[]) => queries.map(query => ({query, scope}));
export const pairs = [...scoped(224, wide), ...scoped(20, narrow), ...scoped(1, [...narrow, 'T4a'])];
export const misses = pairs.filter(cell => cell.query.startsWith('N-'));
export const matches = pairs.filter(cell => matching.some(query => cell.query === query));
export const jointCells: JointCell[] = [
  ...pairs.flatMap(cell => (['V1', ...candidates] as const).map(variant => ({...cell, variant}))),
  ...scoped(224, quartet).map(cell => ({...cell, variant: 'Vf' as const})),
  ...scoped(224, ['T1', 'T4a', 'L1']).map(cell => ({...cell, variant: 'V0' as const})),
].map(cell => ({...cell, p1394: cell.scope === 224 && quartet.some(query => query === cell.query)}));
export const jointOrder = order(jointCells);
export const criteriaHash = '9dcd59dce002c2ca022ed7674ed11ca945c594ce1bab65ab66b4b5b56823cc7c';
export const r6CensusHash = '7e38b710181c61f1e6f6a566f932261057562ee5744adfbf8d20902d11b3eb3b';

export function jointPlan(pages = jointPages()) {
  return {label: 'DIAGNOSTIC', planHashes, criteriaHash, r6CensusHash, seed, cycles,
    sqlHashes: Object.fromEntries(Object.entries(pages).map(([arm, sql]) => [arm, hash(sql)])),
    cells: jointCells, coldRestarts: jointCells.length * cycles * 2, order: jointOrder,
    perCycle: {P: {cold: 1, warm: 3, quartetWarmOff: 3, guardMs: 2000},
      T: {coldOn: 1, warmOn: 1, warmOff: 3, guardMs: 60000}}};
}
