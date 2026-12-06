import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { rebuildFixtureMetadata, walInputs } from './wal/wal-inputs.ts';
import { walOptions } from './wal/wal-options.ts';

test('fixture provenance fingerprints each input and keeps artifact names relative', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wal-inputs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rebuildPath = join(dir, 'rebuild.dump');
  writeFileSync(join(dir, 'fixture.dump'), 'abc');
  writeFileSync(join(dir, 'case.json'), '{}');
  writeFileSync(rebuildPath, 'hello');
  const { w1, rebuild } = await walInputs(walOptions({
    'wal-breakdown': true, 'without-maintenance': true, 'w1-fixture': dir, 'rebuild-index': rebuildPath,
  }));
  assert.deepEqual(w1?.dump.identity, {
    name: 'fixture.dump', sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  });
  assert.deepEqual(w1?.caseFile, {
    name: 'case.json', sha256: '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
  });
  assert.deepEqual(rebuild && rebuild.identity, {
    name: 'rebuild.dump', sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  });
});

test('the isolated rebuild accepts a W1 dump with the fixture builder sidecars', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wal-inputs-w1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dump = join(dir, 'fixture.dump'), meta = join(dir, 'fixture-meta.json');
  const rowCounts = { messages: 580_091, messageSearchTerms: 159_755_534 };
  writeFileSync(dump, 'abc');
  writeFileSync(join(dir, 'case.json'), '{}');
  writeFileSync(meta, JSON.stringify({ scale: 'full', rowCounts, sizesBytes: { dump: 3 } }));
  const { rebuild, w1 } = await walInputs(walOptions({
    'wal-breakdown': true, 'rebuild-only': true, 'rebuild-index': dump,
  }));
  assert.ok(rebuild);
  assert.equal(w1, undefined);
  assert.equal(rebuild.identity.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const metadata = rebuildFixtureMetadata(rebuild);
  assert.deepEqual(metadata.expectedRows, rowCounts);
  assert.equal(metadata.metaFile?.name, 'fixture-meta.json');
  assert.equal(metadata.caseFile?.name, 'case.json');
  writeFileSync(meta, JSON.stringify({ rowCounts, sizesBytes: { dump: 4 } }));
  assert.throws(() => rebuildFixtureMetadata(rebuild), /Invalid fixture-meta.json.*dump size/);
});
