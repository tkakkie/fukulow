import { isDeepStrictEqual } from 'node:util';
import type { Point } from './model.ts';
import type { Arm } from './paired-arms.ts';

export const fullTopics = [10, 1000, 10000];
export const fullMembers = [1, 100, 1000];
export const channels = 10;
export const fullReadRepetitions = 21;
export const initialRepeats = 5;
export const accessChannelCount = (point: Point) => ['join', 'reactivate'].includes(point.operation) ? channels : 1;

export function armOrder(pointIndex: number, repeat: number): [Arm, Arm] {
  return (pointIndex + repeat) % 2 === 0 ? ['eager', 'd'] : ['d', 'eager'];
}

export function pairedEstimate(points: Point[], repeats: number, readRepetitions: number) {
  const armTrials = 2 * points.length * repeats;
  const work = (p: Point) => p.topics * accessChannelCount(p);
  const positionWrites = points.reduce((n, p) => n + (work(p) + accessChannelCount(p))
    * p.members * (p.operation === 'regrant' ? 2 : 1), 0) * 2 * repeats;
  const multiChannelTrials = armTrials;
  const multiChannelPositionWrites = positionWrites;
  // Historical #403 planning rates. Charge both arms at the Eager rate.
  const writeSeconds = (positionWrites + multiChannelPositionWrites) / 40_000;
  const readSeconds = points.reduce((n, p) => n + Math.max(0.005, work(p) / 200_000) + 0.005, 0)
    * 4 * (readRepetitions + 1) * 2 * repeats;
  const minutes = Math.ceil(((armTrials + multiChannelTrials) * 5 + writeSeconds + readSeconds) * 2 / 60);
  return { pairs: armTrials / 2, armTrials, positionWrites, multiChannelTrials, multiChannelPositionWrites, minutes };
}

const sections = ['baselines', 'baseline/counts', 'baseline/projection', 'baseline/topic-positions',
  'sparse/baselines', 'sparse/counts', 'sparse/projection', 'sparse/topic-positions'];
export function oracleDifferences(eager: Record<string, unknown>, d: Record<string, unknown>): string[] {
  const keys = new Set([...sections, ...Object.keys(eager), ...Object.keys(d)]);
  return [...keys].filter(key => !Object.hasOwn(eager, key) || !Object.hasOwn(d, key) || !isDeepStrictEqual(eager[key], d[key]));
}
