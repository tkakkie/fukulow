import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { docker } from '../bench.ts';
import { db, base, k6Reference, sourceCommit } from '../d3r-churn/design.ts';
import { loadArchive, systemIdentifier } from '../d3r-churn/archive.ts';
import { refreshRestoredRole, start, type Names } from '../d3r-churn/cluster.ts';
import { consistency, freshFixture, prepareBodies, recordFixtureRls, verifyMigrationHistory } from '../d3r-churn/fixture.ts';
import { fixtureInputs } from '../d3r-churn/fixture-inputs.ts';
import { identity } from '../d3r-churn/identity.ts';
import type { verifyRls } from '../d3r/rls.ts';
import { resolveImage } from '../manifest.ts';
import type { Options } from './options.ts';

export const scratchName = 'DIAGNOSTIC-work';

// The churn image resolver also requires k6, which has no lane in this diagnostic.
function databaseImages(appImage: string) {
  const pg = resolveImage(docker, base.image, true).id;
  const app = resolveImage(docker, appImage, true).id;
  const revision = docker('image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', app);
  assert.equal(revision, sourceCommit, 'App image revision differs from the pinned production commit');
  return {pg, app, k6: k6Reference};
}

export async function fixture(args: Options, resources: Names, session?: string) {
  const images = databaseImages(args.appImage);
  const scratch = join(args.out, scratchName);
  mkdirSync(scratch, {mode: 0o700});
  const staged = join(scratch, 'staged-backfill');
  let receipt;
  if (args.from) {
    mkdirSync(staged, {mode: 0o700});
    receipt = await loadArchive(args.from, staged, fixtureInputs(args.rows, images.pg));
  }
  const live = await start(resources, images, session, receipt ? staged : undefined);
  const initial = identity(resources, images);
  verifyMigrationHistory(resources);
  let restored;
  if (receipt) {
    refreshRestoredRole(resources, live.appPassword);
    assert.equal(systemIdentifier(resources), receipt.snapshot.systemIdentifier, 'Restored system identifier mismatch');
    const verified = await consistency(resources, args.rows, 'Restored backfill verification');
    assert.ok(verified.equal && verified.termRows === receipt.record.termRows, 'Restored backfill verification mismatch');
    restored = {snapshot: receipt.snapshot, normalized: receipt.normalized, verified};
    rmSync(staged, {recursive: true});
  }
  const {tsv, bodyPool, bodyHash} = await prepareBodies(scratch, args.rows, !!receipt, args.operations);
  const fresh = receipt ? undefined : await freshFixture(resources, args.rows, scratch, tsv);
  recordFixtureRls(resources, args.rows, scratch);
  const rls: ReturnType<typeof verifyRls> = JSON.parse(readFileSync(join(scratch, 'rls.json'), 'utf8'));
  rmSync(scratch, {recursive: true});
  return {bodyPool, info: {...initial, images: {pg: images.pg, app: images.app}, db, placement: live.placement, restored, fresh, bodyHash, rls}};
}
