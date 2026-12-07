import assert from 'node:assert/strict';
import { arms, config, shuffler, type Arm, type Route } from './plan.ts';

export type Phase = 'primary' | 'secondary' | 'late';
export type Profile = 'unthrottled' | 'throttled';
export type BrowserMode = 'full' | 'screenshots-off' | 'script' | 'prime-close' | 'prime-drain';
type Base = { id: string; phase: Phase; warmups: number; samples: number; route: Route };
type BrowserRow = Base & { kind: 'browser'; mode: BrowserMode; profile: Profile };
export type NodeTreatment = 'direct' | 'proxy' | 'headers' | 'encoding' | 'fresh-h2' | 'fresh-agent' | 'offsets' | 'matched' | 'paced';
export type NodeRow = Base & { kind: 'node'; mode: NodeTreatment };
export type Row = BrowserRow | NodeRow;
export type Pair = { row: Row; round: number; warmup: boolean; order: readonly Arm[] };
export const phases = ['primary', 'secondary', 'late'] as const;

const browser = (id: string, phase: Phase, mode: BrowserMode, warmups: number, samples: number,
  route: Route = 'channel', profile: Profile = 'unthrottled'): BrowserRow =>
  ({ id, phase, mode, warmups, samples, route, profile, kind: 'browser' });

const node = (mode: NodeTreatment, phase: Phase = 'primary'): NodeRow => ({
  id: phase === 'late' ? 'late-matched' : mode, phase, mode, kind: 'node', route: 'channel',
  warmups: phase === 'late' ? 2 : 3, samples: phase === 'late' ? 8 : 20,
});

export const matrix: readonly Row[] = [
  browser('opening-full', 'primary', 'full', 0, 15),
  ...(['direct', 'proxy', 'headers', 'encoding', 'fresh-h2', 'fresh-agent', 'offsets', 'matched'] as const).map(mode => node(mode)),
  browser('script', 'primary', 'script', 2, 10),
  browser('prime-close', 'primary', 'prime-close', 2, 10),
  browser('prime-drain', 'primary', 'prime-drain', 2, 10),
  browser('channel-c-full', 'secondary', 'full', 2, 10, 'channel', 'throttled'),
  browser('root-u-full', 'secondary', 'full', 2, 10, 'root'),
  browser('root-c-full', 'secondary', 'full', 2, 10, 'root', 'throttled'),
  browser('channel-c-script', 'secondary', 'script', 2, 10, 'channel', 'throttled'),
  node('paced', 'secondary'),
  browser('late-full', 'late', 'full', 2, 8),
  browser('late-screenshots-off', 'late', 'screenshots-off', 2, 8),
  node('matched', 'late'),
];

export const warmupNavigations = 12;
export const setupCaptures = 8;
export const preflightSets = 12;
export const budget = { expectedMinutes: [54.3, 74.2], stopLaunchMs: 115 * 60_000, capMs: 120 * 60_000 };
export const pairBudget = (row: Row) => row.kind === 'node' ? 20_000 :
  row.mode === 'full' || row.mode === 'screenshots-off' ? 140_000 : 90_000;

export function schedule(seed: number = config.seed): Pair[] {
  const shuffle = shuffler(seed);
  return phases.flatMap(phase => {
    const shuffled = shuffle(matrix.filter(row => row.phase === phase));
    const opening = shuffled.find(row => row.id === 'opening-full');
    const rows = opening ? [opening, ...shuffled.filter(row => row !== opening)] : shuffled;
    const firstArms = new Map(rows.map(row => [row.id, shuffle(arms)]));
    const rounds = Math.max(...rows.map(row => row.warmups + row.samples));
    return Array.from({ length: rounds }, (_, round) =>
      (round % 2 ? [...rows].reverse() : rows).flatMap(row => {
        if (round >= row.warmups + row.samples) return [];
        const warmup = round < row.warmups;
        const pairIndex = warmup ? round : round - row.warmups;
        const first = firstArms.get(row.id) ?? arms;
        return [{ row, round, warmup, order: pairIndex % 2 ? [...first].reverse() : first }];
      })).flat();
  });
}

export function validateSchedule(pairs: Pair[]) {
  assert.equal(new Set(matrix.map(({ id }) => id)).size, 20);
  const cells = { browser: 0, node: 0 };
  const counts = { full: 0, compact: 0, node: 0 };
  for (const row of matrix) {
    cells[row.kind] += 2;
    const visits = pairs.filter(pair => pair.row === row);
    for (const [warmup, count] of [[true, row.warmups], [false, row.samples]] as const) {
      const group = visits.filter(pair => pair.warmup === warmup);
      assert.equal(group.length, count, row.id);
      group.forEach(({ order }, index) => {
        assert.deepEqual([...order].sort(), [...arms]);
        if (index) assert.notEqual(order[0], group[index - 1].order[0], row.id);
      });
    }
    counts[row.kind === 'node' ? 'node' : row.mode === 'full' || row.mode === 'screenshots-off' ? 'full' : 'compact'] += visits.length * 2;
  }
  assert.deepEqual(cells, { browser: 20, node: 20 });
  assert.deepEqual(counts, { full: 142, compact: 96, node: 434 });
  assert.equal(pairs[0].row.id, 'opening-full');
  assert.ok(pairs.every(({ row }, i) => i === 0 || phases.indexOf(row.phase) >= phases.indexOf(pairs[i - 1].row.phase)));
  return { cells, ...counts, setupCaptures, warmupNavigations: warmupNavigations * 2,
    totalNavigations: counts.full + counts.compact + setupCaptures + warmupNavigations * 2, preflightSets, budget };
}
