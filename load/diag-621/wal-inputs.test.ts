import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { walInputs } from './wal/wal-inputs.ts';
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
  assert.deepEqual(rebuild?.metadata, { caseFile: w1?.caseFile });
});

const rowCounts = { messages: 580_091, messageSearchTerms: 159_755_534 };
const fullMetadata = { scale: 'full', rowCounts, sizesBytes: { dump: 3 } };

function fullW1Fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wal-inputs-w1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dump = join(dir, 'fixture.dump');
  writeFileSync(dump, 'abc');
  writeFileSync(join(dir, 'case.json'), '{}');
  writeFileSync(join(dir, 'fixture-meta.json'), JSON.stringify(fullMetadata));
  return { dir, dump };
}

function rebuildOnlyInputs(dump: string) {
  return walInputs(walOptions({
    'wal-breakdown': true, 'rebuild-only': true, 'rebuild-index': dump,
  }));
}

test('the isolated rebuild records the full W1 fixture scale and sidecars', async t => {
  const { dump } = fullW1Fixture(t);
  const { rebuild, w1 } = await rebuildOnlyInputs(dump);
  assert.ok(rebuild);
  assert.equal(w1, undefined);
  assert.equal(rebuild.identity.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const { metadata } = rebuild;
  assert.equal(metadata.scale, 'full');
  assert.deepEqual(metadata.expectedRows, rowCounts);
  assert.equal(metadata.metaFile?.name, 'fixture-meta.json');
  assert.equal(metadata.caseFile?.name, 'case.json');
});

test('the isolated rebuild requires the dump name fixture.dump', async t => {
  const { dir } = fullW1Fixture(t);
  const otherDump = join(dir, 'other.dump');
  writeFileSync(otherDump, 'abc');
  await assert.rejects(rebuildOnlyInputs(otherDump), /Setup failure: .*dump named fixture\.dump/);
});

for (const name of ['fixture-meta.json', 'case.json']) {
  test(`the isolated rebuild requires ${name}`, async t => {
    const { dir, dump } = fullW1Fixture(t);
    rmSync(join(dir, name));
    await assert.rejects(rebuildOnlyInputs(dump), { message: `Setup failure: --rebuild-only requires ${name}` });
  });

  test(`the isolated rebuild rejects malformed or non-object ${name}`, async t => {
    const { dir, dump } = fullW1Fixture(t);
    writeFileSync(join(dir, name), '{');
    await assert.rejects(rebuildOnlyInputs(dump), { message: `Setup failure: malformed JSON in ${name}` });
    for (const json of ['null', '[]', '"abc"']) {
      writeFileSync(join(dir, name), json);
      await assert.rejects(rebuildOnlyInputs(dump), { message: `Setup failure: ${name} must contain a JSON object` });
    }
  });
}

test('the isolated rebuild rejects a missing or non-full scale', async t => {
  const { dir, dump } = fullW1Fixture(t);
  for (const scale of [undefined, 'small']) {
    writeFileSync(join(dir, 'fixture-meta.json'), JSON.stringify({ ...fullMetadata, scale }));
    await assert.rejects(rebuildOnlyInputs(dump), { message: 'Setup failure: fixture-meta.json scale must be "full"' });
  }
});

test('the isolated rebuild checks the metadata row counts and dump size', async t => {
  const { dir, dump } = fullW1Fixture(t);
  for (const metadata of [{ ...fullMetadata, rowCounts: undefined }, { ...fullMetadata, sizesBytes: { dump: 4 } }]) {
    writeFileSync(join(dir, 'fixture-meta.json'), JSON.stringify(metadata));
    await assert.rejects(rebuildOnlyInputs(dump), /Setup failure: invalid fixture-meta\.json row counts or dump size/);
  }
});
