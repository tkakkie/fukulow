import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { save } from '../bench.ts';
import { verifiedBackfill, type BackfillRecord } from '../d3r/backfill.ts';
import { preserveSnapshot, receiptFile, snapshotFile, stageSnapshot } from '../d3r/snapshot.ts';
import { owner, type Names } from './cluster.ts';
import type { FixtureInputs } from './fixture-inputs.ts';

type Receipt = {
  kind: 'd3r-churn-phase-a';
  provenance: {fixtureInputs: FixtureInputs};
  record: BackfillRecord;
  normalized: {removedEmptyWatermarks: number; normalizedEmptyTopics: number};
  snapshot: Awaited<ReturnType<typeof preserveSnapshot>>;
};

export const systemIdentifier = (resources: Names) =>
  owner(resources, 'SELECT system_identifier FROM pg_control_system();');

export async function preserve(resources: Names, out: string, fixtureInputs: FixtureInputs, record: BackfillRecord,
  normalized: Receipt['normalized']) {
  const snapshot = await preserveSnapshot(resources.server, out, systemIdentifier(resources));
  const receipt: Receipt = {kind: 'd3r-churn-phase-a', provenance: {fixtureInputs}, record, normalized, snapshot};
  save(join(out, receiptFile), receipt);
}

export async function loadArchive(dir: string, stage: string, expected: FixtureInputs) {
  let receipt: Receipt;
  try { receipt = JSON.parse(readFileSync(join(dir, receiptFile), 'utf8')); }
  catch { throw new Error('Expected a Phase A archive prepared with the production migrate command'); }
  assert.equal(receipt?.kind, 'd3r-churn-phase-a', 'Expected a Phase A archive prepared with the production migrate command (v18 archives are incompatible)');
  assert.ok(receipt.provenance?.fixtureInputs && !Object.hasOwn(receipt.provenance, 'manifest'),
    'Legacy manifest-keyed archive is incompatible; prepare a new Phase A archive with fixtureInputs');
  assert.ok(isDeepStrictEqual(receipt.provenance.fixtureInputs, expected), 'Backfill archive fixtureInputs mismatch');
  assert.ok(verifiedBackfill(receipt.record, expected.rows), 'Backfill archive verification mismatch');
  assert.ok(receipt.snapshot?.file === snapshotFile && /^\d+$/.test(receipt.snapshot.systemIdentifier), 'Invalid backfill archive identity');
  assert.ok(Object.keys(receipt.normalized ?? {}).length === 2 &&
    [receipt.normalized.removedEmptyWatermarks, receipt.normalized.normalizedEmptyTopics]
      .every(n => Number.isSafeInteger(n) && n >= 0), 'Missing fixture normalization receipt');
  await stageSnapshot(join(dir, snapshotFile), {bytes: receipt.snapshot.bytes, sha256: receipt.snapshot.sha256}, stage);
  return receipt;
}
