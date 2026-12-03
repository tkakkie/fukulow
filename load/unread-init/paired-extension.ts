import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { matrix, type Point } from './model.ts';
import { evaluatePoint, type TrialPair } from './paired-gates.ts';
import { armOrder, channels, fullMembers, fullReadRepetitions, fullTopics } from './paired-rules.ts';

type PointResult = ReturnType<typeof evaluatePoint>;
export interface ExtensionLink { from: string; points: string[]; repeats: number }
export interface PairedResults {
  complete: boolean;
  pilot: boolean;
  points: Point[];
  repeats: number;
  readRepetitions: number;
  channels: number;
  pointResults: PointResult[];
  extension?: ExtensionLink;
}

export const pointName = (point: Point, index: number) => `${index + 1}-${point.operation}-t${point.topics}-m${point.members}`;

export function pointJob(point: Point, index: number, repeats: number, pairs: TrialPair[] = []) {
  return { point, index, name: pointName(point, index), pairs,
    pending: Array.from({ length: repeats }, (_, offset) => {
      const repeat = pairs.length + offset;
      return { repeat, order: armOrder(index, repeat) };
    }) };
}

export function planExtension(source: PairedResults, names: string[], repeats: number, loadPairs: (name: string) => TrialPair[]) {
  if (!source.complete) throw new Error('extension requires a complete run');
  if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 100) throw new Error('extension repeats must be 1–100');
  if (names.some(name => !name) || !names.length || new Set(names).size !== names.length) {
    throw new Error('--points must list distinct point names');
  }
  const expected = source.pilot ? matrix([fullTopics[0]], [fullMembers[0]]) : matrix(fullTopics, fullMembers);
  if (!isDeepStrictEqual(source.points, expected) || source.channels !== channels
      || source.readRepetitions !== (source.pilot ? 3 : fullReadRepetitions)) throw new Error('extension matrix or read repetitions mismatch');
  if (source.pointResults.length !== expected.length
      || source.pointResults.some((result, i) => !isDeepStrictEqual(result.point, expected[i]))) throw new Error('incomplete point results');
  const available = expected.map(pointName);
  for (const name of names) if (!available.includes(name)) throw new Error(`unknown point: ${name}`);
  return expected.flatMap((point, index) => {
    const name = available[index];
    if (!names.includes(name)) return [];
    const result = source.pointResults[index];
    if (result.verdict === 'fail') throw new Error(`cannot extend failed point: ${name}`);
    if (result.verdict !== 'inconclusive') throw new Error(`extension requires an inconclusive point: ${name}`);
    if (source.extension && !source.extension.points.includes(name)) {
      throw new Error(`re-extension requires a point extended by the parent run: ${name}`);
    }
    const pairs = loadPairs(name);
    if (pairs.length !== result.latency.deltas.length) throw new Error(`historical pair count mismatch: ${name}`);
    if (pairs.length + repeats > 100) throw new Error(`total exceeds 100 pairs: ${name}`);
    if (evaluatePoint(point, pairs, source.pilot, source.readRepetitions).verdict !== result.verdict) {
      throw new Error(`historical point verdict mismatch: ${name}`);
    }
    return [pointJob(point, index, repeats, pairs)];
  });
}

export function loadExtension(dir: string, selection: string, repeats: number) {
  const from = realpathSync(dir);
  const points = selection.split(',').map(name => name.trim());
  const source = JSON.parse(readFileSync(join(from, 'results.json'), 'utf8')) as PairedResults;
  const jobs = planExtension(source, points, repeats, name => JSON.parse(readFileSync(join(from, `${name}-pairs.json`), 'utf8')));
  return { link: { from, points, repeats } satisfies ExtensionLink, source, jobs };
}

export function updatePoint(results: PointResult[], job: ReturnType<typeof pointJob>, pilot: boolean, readRepetitions: number) {
  results[job.index] = evaluatePoint(job.point, job.pairs, pilot, readRepetitions);
}
