import { isDeepStrictEqual } from 'node:util';
import type { Point } from './model.ts';
import type { Arm } from './paired-arms.ts';

export const fullTopics = [10, 1000, 10000];
export const fullMembers = [1, 100, 1000];
export const channels = 10;
export const fullReadRepetitions = 21;
export const pilotPairs = 2;

export interface Look { index: number; cumulativePairs: number; alpha: number }

// Bonferroni spending per gate and direction: give look 1 the smallest
// attainable sign tail with five pairs (1/32), then split the balance equally.
// The sum is 0.05 even when later looks depend on earlier results.
export const decisionAlpha = 0.05;
export const lookSchedule = Object.freeze([
  Object.freeze({ index: 1, cumulativePairs: 5, alpha: 0.03125 }),
  Object.freeze({ index: 2, cumulativePairs: 10, alpha: 0.00625 }),
  Object.freeze({ index: 3, cumulativePairs: 25, alpha: 0.00625 }),
  Object.freeze({ index: 4, cumulativePairs: 100, alpha: 0.00625 }),
] as const satisfies readonly Look[]);
export const accessChannelCount = (point: Point) => ['join', 'reactivate'].includes(point.operation) ? channels : 1;

export function armOrder(pointIndex: number, repeat: number): [Arm, Arm] {
  return (pointIndex + repeat) % 2 === 0 ? ['eager', 'd'] : ['d', 'eager'];
}

export function pairedEstimate(points: Point[], repeats: number, readRepetitions: number, collectFrontier = true) {
  const armTrials = 2 * points.length * repeats;
  const work = (p: Point) => p.topics * accessChannelCount(p);
  const positionWritesPerRepeat = points.reduce((n, p) => n + (work(p) + accessChannelCount(p))
    * p.members * (p.operation === 'regrant' ? 2 : 1), 0) * 2;
  const positionWrites = positionWritesPerRepeat * repeats;
  const multiChannelTrials = armTrials;
  const multiChannelPositionWrites = positionWrites;
  const frontierWriterTrials = collectFrontier ? points.length * 2 * 2 : 0;
  const frontierPositionWrites = collectFrontier ? positionWritesPerRepeat * 2 : 0;
  // Historical #403 planning rates. Charge both arms at the Eager rate.
  const writeSeconds = (positionWrites + multiChannelPositionWrites + frontierPositionWrites) / 40_000;
  const readSeconds = points.reduce((n, p) => n + Math.max(0.005, work(p) / 200_000) + 0.005, 0)
    * 4 * (readRepetitions + 1) * 2 * repeats;
  const minutes = Math.ceil(((armTrials + multiChannelTrials + frontierWriterTrials) * 5 + writeSeconds + readSeconds) * 2 / 60);
  return { pairs: armTrials / 2, armTrials, positionWrites, multiChannelTrials, multiChannelPositionWrites,
    frontierWriterTrials, frontierPositionWrites, minutes };
}

const sections = ['baselines', 'baseline/counts', 'baseline/projection', 'baseline/topic-positions',
  'sparse/baselines', 'sparse/counts', 'sparse/projection', 'sparse/topic-positions'];
export function oracleDifferences(eager: Record<string, unknown>, d: Record<string, unknown>): string[] {
  const keys = new Set([...sections, ...Object.keys(eager), ...Object.keys(d)]);
  return [...keys].filter(key => !Object.hasOwn(eager, key) || !Object.hasOwn(d, key) || !isDeepStrictEqual(eager[key], d[key]));
}
