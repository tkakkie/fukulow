import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { requirePointFrontier, type PointFrontierEvidence } from './frontier-evidence.ts';
import { matrix, type Point } from './model.ts';
import { evaluatePoint, validatePointEvidence, type TrialPair } from './paired-gates.ts';
import { armOrder, channels, fullMembers, fullReadRepetitions, fullTopics, lookSchedule, pilotPairs, type Look } from './paired-rules.ts';

type PointResult = ReturnType<typeof evaluatePoint>;
export interface ExtensionLink { from: string; points: string[]; repeats: number; look: Look }
export interface PairedResults {
  complete: boolean;
  pilot: boolean;
  points: Point[];
  lookSchedule: readonly Look[];
  look: Look | null;
  readRepetitions: number;
  channels: number;
  pointResults: PointResult[];
  extension?: ExtensionLink;
}

export const pointName = (point: Point, index: number) => `${index + 1}-${point.operation}-t${point.topics}-m${point.members}`;

export function pointJob(point: Point, index: number, look: Look | null, pairs: TrialPair[] = [], frontierEvidence?: PointFrontierEvidence) {
  return { point, index, name: pointName(point, index), look, pairs, frontierEvidence,
    pending: Array.from({ length: (look?.cumulativePairs ?? pilotPairs) - pairs.length }, (_, offset) => {
      const repeat = pairs.length + offset;
      return { repeat, order: armOrder(index, repeat) };
    }) };
}

export function planExtension(source: PairedResults, names: string[], loadPairs: (name: string) => TrialPair[],
    loadFrontier: (name: string) => PointFrontierEvidence | undefined) {
  if (!source.complete) throw new Error('extension requires a complete run');
  if (source.pilot) throw new Error('extension requires a full run');
  if (!isDeepStrictEqual(source.lookSchedule, lookSchedule)) throw new Error('extension look schedule mismatch');
  if (names.some(name => !name) || !names.length || new Set(names).size !== names.length) {
    throw new Error('--points must list distinct point names');
  }
  const expected = matrix(fullTopics, fullMembers);
  if (!isDeepStrictEqual(source.points, expected) || source.channels !== channels
      || source.readRepetitions !== fullReadRepetitions) throw new Error('extension matrix or read repetitions mismatch');
  if (source.pointResults.length !== expected.length
      || source.pointResults.some((result, i) => !isDeepStrictEqual(result.point, expected[i]))) throw new Error('incomplete point results');
  const available = expected.map(pointName);
  const previous = lookSchedule.find(look => look.index === source.look?.index);
  if (!previous || !isDeepStrictEqual(source.look, previous)) throw new Error('extension source look mismatch');
  if (source.extension) {
    const prior = lookSchedule[previous.index - 2];
    if (!prior || !isDeepStrictEqual(source.extension.look, previous)
        || source.extension.repeats !== previous.cumulativePairs - prior.cumulativePairs) {
      throw new Error('extension link does not match the scheduled look increment');
    }
  } else if (previous.index !== 1) {
    throw new Error('extension source after look 1 requires an extension link');
  }
  for (const [index, result] of source.pointResults.entries()) {
    const name = available[index];
    const pointLook = lookSchedule.find(look => look.index === result.look?.index);
    const latest = !source.extension || source.extension.points.includes(name);
    if (!pointLook || !isDeepStrictEqual(result.look, pointLook)
        || (latest ? pointLook.index !== previous.index : pointLook.index >= previous.index)) {
      throw new Error(`extension point look mismatch: ${name}`);
    }
  }
  for (const name of names) if (!available.includes(name)) throw new Error(`unknown point: ${name}`);
  const look = lookSchedule.at(previous.index);
  if (!look) throw new Error('source has reached the final scheduled look');
  const inheritedFrontier = expected.map((point, index) => {
    const name = available[index];
    const evidence = loadFrontier(name);
    requirePointFrontier(point, evidence);
    if (!isDeepStrictEqual(evidence, source.pointResults[index].frontierEvidence)) {
      throw new Error(`historical frontier path evidence mismatch: ${name}`);
    }
    return evidence;
  });
  const jobs = expected.flatMap((point, index) => {
    const name = available[index];
    if (!names.includes(name)) return [];
    const result = source.pointResults[index];
    if (result.verdict === 'fail') throw new Error(`cannot extend failed point: ${name}`);
    if (result.verdict !== 'inconclusive') throw new Error(`extension requires an inconclusive point: ${name}`);
    if (source.extension && !source.extension.points.includes(name)) {
      throw new Error(`re-extension requires a point extended by the parent run: ${name}`);
    }
    const pairs = loadPairs(name);
    if (pairs.length !== previous.cumulativePairs || pairs.length !== result.latency.deltas.length) {
      throw new Error(`historical pair count mismatch: ${name}`);
    }
    const evidence = inheritedFrontier[index];
    const historical = evaluatePoint(point, pairs, previous, source.readRepetitions, evidence);
    if (!isDeepStrictEqual(historical.trialEvidence, result.trialEvidence)) throw new Error(`historical point evidence mismatch: ${name}`);
    if (historical.verdict !== result.verdict) {
      throw new Error(`historical point verdict mismatch: ${name}`);
    }
    return [pointJob(point, index, look, pairs, evidence)];
  });
  for (const [index, result] of source.pointResults.entries()) {
    const name = available[index];
    if (names.includes(name)) continue;
    const evidence = validatePointEvidence(expected[index], loadPairs(name), result.look);
    if (!isDeepStrictEqual(evidence, result.trialEvidence)) throw new Error(`historical point evidence mismatch: ${name}`);
  }
  return { jobs, look, repeats: look.cumulativePairs - previous.cumulativePairs };
}

export function loadExtension(dir: string, selection: string) {
  const from = realpathSync(dir);
  const points = selection.split(',').map(name => name.trim());
  const source = JSON.parse(readFileSync(join(from, 'results.json'), 'utf8')) as PairedResults;
  const read = (file: string) => JSON.parse(readFileSync(join(from, file), 'utf8'));
  const { jobs, look, repeats } = planExtension(source, points, name => read(`${name}-pairs.json`), name => read(`${name}-frontier.json`));
  return { link: { from, points, repeats, look } satisfies ExtensionLink, source, jobs };
}

export function updatePoint(results: PointResult[], job: ReturnType<typeof pointJob>, readRepetitions: number) {
  results[job.index] = evaluatePoint(job.point, job.pairs, job.look, readRepetitions, job.frontierEvidence);
}
