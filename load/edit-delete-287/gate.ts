import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readSealed, sha256 } from '../harness-core/sealed-jsonl.ts';
import { imageId } from '../first-paint-1487/image-environment.ts';
import { judge, type Round } from './judge.ts';

export type EvidencePins = {harness: string; app: string; db: string};
type Seal = {mode?: string; label?: string; pins?: EvidencePins; complete?: boolean; rawSha256?: string; provenanceSha256?: string};
type Go = {issue?: number; mode?: string; pins?: EvidencePins; rehearsalSha256?: string; quote?: string; date?: string};

export const rehearsalLabel = 'REHEARSAL / NOT EVIDENCE';
const shaPattern = /^[a-f0-9]{64}$/;

export function requireFormalApproval(pins: EvidencePins, go: Go | undefined, rehearsal: {raw: string; seal: string; provenance: string} | undefined) {
  if (!go || go.issue !== 287 || go.mode !== 'formal' || typeof go.quote !== 'string' || !go.quote.trim() ||
      typeof go.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(go.date) || !Number.isFinite(Date.parse(go.date)) ||
      !isDeepStrictEqual(go.pins, pins)) throw new Error('Formal requires an explicit approval file for these pins');
  if (!rehearsal || go.rehearsalSha256 !== sha256(rehearsal.seal)) throw new Error('Formal requires the approved rehearsal seal');
  const seal = JSON.parse(rehearsal.seal) as Seal;
  if (!seal || seal.mode !== 'rehearsal' || seal.label !== rehearsalLabel || seal.complete !== true ||
      !/^[a-f0-9]{40}$/.test(pins.harness) || !imageId.test(pins.app) || !imageId.test(pins.db) ||
      !isDeepStrictEqual(seal.pins, pins) || !shaPattern.test(seal.rawSha256 ?? '')) {
    throw new Error('Formal requires a completed rehearsal at the same harness SHA and image digests');
  }
  const rows = readEvidence(seal, rehearsal.raw, rehearsal.provenance);
  if (judge('rehearsal', rows).status !== 'PASS') throw new Error('Formal requires every rehearsal gate to pass');
}

export function checkFormalFiles(pins: EvidencePins, rehearsal: string, approvalFile: string) {
  const {harness, app, db} = pins;
  return requireFormalApproval({harness, app, db}, JSON.parse(readFileSync(approvalFile, 'utf8')), {
    raw: readFileSync(join(rehearsal, 'raw.jsonl'), 'utf8'), seal: readFileSync(join(rehearsal, 'seal.json'), 'utf8'),
    provenance: readFileSync(join(rehearsal, 'provenance.jsonl'), 'utf8'),
  });
}

export function readEvidence(seal: Seal, raw: string, provenance: string): Round[] {
  if (!shaPattern.test(seal.rawSha256 ?? '') || !shaPattern.test(seal.provenanceSha256 ?? ''))
    throw new Error('Missing evidence digests');
  const rows = readSealed(raw, seal.rawSha256!);
  const records = readSealed(provenance, seal.provenanceSha256!);
  const head = records[0];
  if (!head || head.mode !== seal.mode || head.label !== seal.label || !isDeepStrictEqual(seal.pins,
    {harness: head.pins?.harness, app: head.pins?.app, db: head.pins?.db}))
    throw new Error('Provenance header does not match the seal');
  return rows;
}

if (import.meta.main) {
  const [directory, ...extra] = process.argv.slice(2);
  if (!directory || extra.length) throw new Error('Usage: gate.ts <sealed output directory>');
  const unavailable: ReturnType<typeof judge> = {status: 'NOT EVALUATED', rounds: []};
  let result = unavailable;
  try {
    const seal = JSON.parse(readFileSync(join(directory, 'seal.json'), 'utf8')) as Seal;
    if ((seal?.mode === 'rehearsal' || seal?.mode === 'formal') && seal.complete === true && shaPattern.test(seal.rawSha256 ?? '')) {
      const raw = readFileSync(join(directory, 'raw.jsonl'), 'utf8');
      result = judge(seal.mode, readEvidence(seal, raw, readFileSync(join(directory, 'provenance.jsonl'), 'utf8')));
    }
  } catch {
    result = unavailable;
  }
  console.log(JSON.stringify(result, null, 2));
}
