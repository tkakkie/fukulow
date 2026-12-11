import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cMatrix, pointId } from './c-fixture.ts';
import { scorePoint, type CPair } from './c-gates.ts';
import { sha256 } from './paired-arms.ts';
import { fullReadRepetitions, lookSchedule, type Look } from './paired-rules.ts';

export type PointResult = ReturnType<typeof scorePoint>;
export interface PointRecord { score: PointResult; pairHash: string; pathHash: string }
export interface CResults {
  complete: boolean;
  rehearsal: boolean;
  points: ReturnType<typeof cMatrix>;
  look: Look | null;
  lookSchedule: typeof lookSchedule;
  readRepetitions: number;
  selected: string[];
  records: Record<string, PointRecord>;
  parent?: string;
}

export function nextLook(source: CResults, names: string[]) {
  if (!source.complete || source.rehearsal || !source.look ||
      !isDeepStrictEqual(source.lookSchedule, lookSchedule) || !isDeepStrictEqual(source.points, cMatrix(false)) ||
      source.readRepetitions !== fullReadRepetitions) throw new Error('extension requires a complete formal C run');
  const prior = lookSchedule[source.look.index - 1];
  const next = lookSchedule[source.look.index];
  if (!next || !isDeepStrictEqual(source.look, prior)) throw new Error('extension has no next scheduled look');
  if (!names.length || names.some(n => !n) || new Set(names).size !== names.length) throw new Error('select distinct point IDs');
  if (Object.values(source.records).some(r => r.score.verdict === 'fail')) throw new Error('a failed gate already rejected C');
  for (const name of names) {
    const record = source.records[name];
    if (!source.selected.includes(name) || !record?.score.extendable || !isDeepStrictEqual(record.score.look, prior)) {
      throw new Error(`point is not eligible for the next look: ${name}`);
    }
  }
  return next;
}

export function readExtensionPins(parent: string, head: string, requestedRevision?: string) {
  const pins = JSON.parse(readFileSync(join(parent, 'pins.json'), 'utf8')) as {
    product?: { commit?: unknown }; aaEvidence?: unknown;
  } | null;
  const revision = pins?.product?.commit;
  if (!pins || typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('extension pins.json must contain a full product commit SHA');
  }
  if (requestedRevision !== undefined && requestedRevision !== revision) {
    throw new Error('--revision must match the commit pinned by the parent run');
  }
  if (head !== revision) throw new Error('extension requires HEAD to match the commit pinned by the parent run');
  return { pins, revision };
}

export function restoreExtension(path: string, selection: string, revision: string) {
  const parent = realpathSync(path);
  const { pins } = readExtensionPins(parent, revision);
  const selected = selection.split(',').map(s => s.trim());
  const read = (file: string) => readFileSync(join(parent, file), 'utf8');
  const source = JSON.parse(read('results.json')) as CResults;
  const look = nextLook(source, selected);
  const inherited = source.points.map((p, index) => {
    const name = pointId(p);
    const record = source.records[name];
    const pairText = read(`${name}-pairs.json`);
    const pathText = read(`${name}-paths.json`);
    const pairs = JSON.parse(pairText) as CPair[];
    if (!record?.score.look || record.pairHash !== sha256(pairText) || record.pathHash !== sha256(pathText)
        || !isDeepStrictEqual(record.score, scorePoint(p, index, pairs, record.score.look, fullReadRepetitions))) {
      throw new Error(`historical evidence mismatch for ${name}`);
    }
    return { name, pairs, pairText, pathText };
  });
  return { parent, selected, source, look, inherited, pins };
}
