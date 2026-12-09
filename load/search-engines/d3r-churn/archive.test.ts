import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readSource } from '../d3r/path.ts';
import { receiptFile, snapshotFile, snapshotIdentity } from '../d3r/snapshot.ts';
import { loadArchive } from './archive.ts';
import { fixtureInputs } from './fixture-inputs.ts';
import { loadManifest } from './manifest.ts';

const image = 'sha256:' + '1'.repeat(64);
const inputs = fixtureInputs(100, image);

async function archive(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-churn-archive-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const stage = join(dir, 'stage');
  mkdirSync(stage);
  writeFileSync(join(dir, snapshotFile), 'fake snapshot');
  const receipt = {
    kind: 'd3r-churn-phase-a',
    provenance: {fixtureInputs: inputs},
    normalized: {removedEmptyWatermarks: 5, normalizedEmptyTopics: 2},
    record: {durationMs: 1, walBytes: 2, tableBytes: 3, termRows: 4, inserted: 4,
      indexes: {message_search_terms_lookup: 5},
      verification: {equal: true, checked: inputs.rows, expectedTermRows: 4, mismatches: 0}},
    snapshot: {file: snapshotFile, systemIdentifier: '567', ...await snapshotIdentity(join(dir, snapshotFile))},
  };
  const write = (value: unknown) => writeFileSync(join(dir, receiptFile), JSON.stringify(value));
  write(receipt);
  return {dir, stage, receipt, write};
}

test('a harness-only manifest revision does not invalidate fixture reuse', async t => {
  const {dir, stage, receipt} = await archive(t);
  assert.deepEqual(await loadArchive(dir, stage, fixtureInputs(100, image)), receipt);
  assert.equal(readFileSync(join(stage, snapshotFile), 'utf8'), 'fake snapshot');
});

test('the v32 product and SQLx history require a fresh v33 backfill', async t => {
  const {dir, stage, receipt, write} = await archive(t);
  const prior: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v32.json')).frozen;
  const files = inputs.sourceHashes.filter(({path}) => path !== 'load/search-engines/d3r-churn/backfill.ts');
  const oldHashes = new Map(prior.sourceHashes.map(({path, sha256}) => [path, sha256]));
  const previous = {...inputs, productCommit: prior.sourceCommit,
    migrations: prior.migrations.map(path => ({path, sha384: createHash('sha384').update(readSource(path)).digest('hex')})),
    sourceHashes: files.map(({path}) => ({path, sha256: oldHashes.get(path)})),
  };
  assert.deepEqual(inputs.migrations.slice(0, prior.migrations.length), previous.migrations);
  assert.equal(inputs.migrations.length - previous.migrations.length, 4);
  const record = {...receipt.record, indexes: {...receipt.record.indexes, message_search_terms_maintenance: 6}};
  write({...receipt, provenance: {fixtureInputs: previous}, record});
  await assert.rejects(loadArchive(dir, stage, inputs), /fixtureInputs mismatch/);
  write({...receipt, record});
  await assert.rejects(loadArchive(dir, stage, inputs), /archive verification mismatch/);
});

test('fixture identity rejects changed generation, product, database, migration and source inputs', async t => {
  const {dir, stage, receipt, write} = await archive(t);
  for (const different of [
    {...inputs, rows: inputs.rows + 1}, {...inputs, seed: inputs.seed + 1},
    {...inputs, generatorHash: 'other'}, {...inputs, productCommit: 'other'},
    {...inputs, postgres: {...inputs.postgres, image: 'other'}},
    {...inputs, postgres: {...inputs.postgres, serverVersion: 'other'}},
    {...inputs, migrations: [{...inputs.migrations[0], sha384: 'other'}, ...inputs.migrations.slice(1)]},
    {...inputs, migrations: inputs.migrations.slice(1)},
    {...inputs, sourceHashes: [{...inputs.sourceHashes[0], sha256: 'other'}, ...inputs.sourceHashes.slice(1)]},
  ]) {
    write({...receipt, provenance: {fixtureInputs: different}});
    await assert.rejects(loadArchive(dir, stage, inputs), /fixtureInputs mismatch/);
  }
});

test('old manifest-keyed receipts and v18 backups are rejected', async t => {
  const {dir, stage, receipt, write} = await archive(t);
  write({...receipt, provenance: {manifest: 'v22'}});
  await assert.rejects(loadArchive(dir, stage, inputs), /Legacy manifest-keyed archive is incompatible/);
  write({manifestHash: 'v18'});
  await assert.rejects(loadArchive(dir, stage, inputs), /production migrate command.*v18/);
});

test('archive reuse still requires backfill verification, normalization and exact snapshot bytes', async t => {
  const {dir, stage, receipt, write} = await archive(t);
  write({...receipt, record: {...receipt.record, inserted: 0}});
  await assert.rejects(loadArchive(dir, stage, inputs), /archive verification mismatch/);
  write({...receipt, normalized: {removedEmptyWatermarks: 0, other: 0}});
  await assert.rejects(loadArchive(dir, stage, inputs), /normalization receipt/);
  write({...receipt, snapshot: {...receipt.snapshot, systemIdentifier: ''}});
  await assert.rejects(loadArchive(dir, stage, inputs), /archive identity/);
  write(receipt);
  writeFileSync(join(dir, snapshotFile), 'wrong snapshot');
  await assert.rejects(loadArchive(dir, stage, inputs), /snapshot identity mismatch/);
});
