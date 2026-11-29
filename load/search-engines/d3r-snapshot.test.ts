import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { backfillRecord, rlsRecord } from './d3r.test.fixtures.ts';
import { hash } from './manifest.ts';
import { loadManifest } from './d3r/manifest.ts';
import { discardRehearsalSnapshot, stagingDirectory } from './d3r/run.ts';
import { loadBackfill, preserveSnapshot, receiptFile, removeSnapshot, snapshotFile, snapshotIdentity, snapshotLaunch, stageSnapshot } from './d3r/snapshot.ts';

test('rehearsal staging checks the extracted copy, deletes only archives and is never a formal backfill', async t => {
  const out = mkdtempSync(join(tmpdir(), 'd3r-rehearsal-stage-test-'));
  t.after(() => rmSync(out, {recursive: true, force: true}));
  const archive = join(out, snapshotFile);
  writeFileSync(archive, 'physical archive');
  const identity = await snapshotIdentity(archive);
  const staging = join(out, stagingDirectory);
  mkdirSync(staging);
  assert.equal(await stageSnapshot(archive, identity, staging), staging);
  assert.equal(readFileSync(join(staging, snapshotFile), 'utf8'), 'physical archive');
  await assert.rejects(stageSnapshot(archive, {...identity, sha256: 'b'.repeat(64)}, staging), /snapshot identity mismatch/);
  await assert.rejects(stageSnapshot(archive, {...identity, bytes: identity.bytes + 1}, staging), /snapshot identity mismatch/);
  const {sha256: manifestHash} = loadManifest();
  writeFileSync(join(out, 'rehearsal-handoff.json'), JSON.stringify({label: 'REHEARSAL / NON-EVALUATION',
    snapshot: {file: snapshotFile, systemIdentifier: '42', ...identity}}));
  writeFileSync(join(out, 'finished.json'), JSON.stringify({manifestHash, runKind: 'rehearsal'}));
  writeFileSync(join(out, 'run-status.json'), JSON.stringify({manifestHash, valid: true, cleanupVerified: true}));
  await assert.rejects(loadBackfill(out, manifestHash, 1_000_000, 1000), /ENOENT/);
  discardRehearsalSnapshot(out);
  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(join(staging, snapshotFile)), false);
  assert.deepEqual(readdirSync(staging), [], 'the bind-mounted staging directory stays for docker restart');
  discardRehearsalSnapshot(out);
});

test('formal startup requires the completed backfill receipt and exact snapshot; cleanup deletes only the archive', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-snapshot-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const archive = join(dir, snapshotFile);
  const manifestHash = 'frozen-manifest';
  const load = () => loadBackfill(dir, manifestHash, 1_000_000, 1000);
  await assert.rejects(load, /ENOENT/);
  writeFileSync(archive, 'fake tar data');
  const receipt = {manifestHash, snapshot: {file: snapshotFile, systemIdentifier: '123', ...await snapshotIdentity(archive)},
    records: {base: backfillRecord(1_000_000), small: backfillRecord(1000), denial: backfillRecord(20_011)}, rls: rlsRecord()};
  const writeReceipt = (runKind = 'backfill-only') => {
    writeFileSync(join(dir, receiptFile), JSON.stringify(receipt));
    writeFileSync(join(dir, 'finished.json'), JSON.stringify({manifestHash, runKind, backfillReceiptHash: hash(JSON.stringify(receipt))}));
    writeFileSync(join(dir, 'run-status.json'), JSON.stringify({manifestHash, valid: true, cleanupVerified: true}));
  };
  writeReceipt('smoke');
  await assert.rejects(load, /completed, verified backfill/);
  writeReceipt();
  assert.deepEqual((await load()).receipt, receipt);
  await assert.rejects(loadBackfill(dir, 'different-manifest', 1_000_000, 1000), /completed, verified backfill/);
  receipt.records.base.verification.mismatches = 1;
  writeReceipt();
  await assert.rejects(load, /Invalid backfill verification/);
  receipt.records.base.verification.mismatches = 0;
  writeReceipt();
  const launch = snapshotLaunch(dir);
  assert.match(launch.options[1], /target=\/backfill,readonly/);
  assert.match(launch.args[1], /tar -xpf \/backfill\/verified-cluster\.tar -C "\$PGDATA"/);
  writeFileSync(archive, 'bad! tar data');
  await assert.rejects(load, /snapshot identity mismatch/);
  writeFileSync(archive, 'fake tar data');
  removeSnapshot((await load()).directory);
  await assert.rejects(load, /ENOENT/);
  assert.equal(JSON.parse(readFileSync(join(dir, receiptFile), 'utf8')).manifestHash, manifestHash);
});

test('snapshot creation verifies the physical backup before publishing the archive', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-snapshot-create-test-'));
  const previousPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(dir, {recursive: true, force: true});
  });
  const log = join(dir, 'calls');
  writeFileSync(join(dir, 'docker'), `#!${process.execPath}
import { appendFileSync, existsSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args[2] === 'pg_verifybackup' && !existsSync(${JSON.stringify(log + '.allow')})) process.exit(1);
if (args[2] === 'tar') process.stdout.write('physical archive');
`, {mode: 0o700});
  process.env.PATH = dir + ':' + previousPath;
  await assert.rejects(preserveSnapshot('owned', dir, '12345'), /docker exec failed/);
  assert.throws(() => readFileSync(join(dir, snapshotFile)), /ENOENT/);
  writeFileSync(log + '.allow', '');
  const receipt = await preserveSnapshot('owned', dir, '12345');
  assert.deepEqual(receipt, {file: snapshotFile, systemIdentifier: '12345',
    bytes: 'physical archive'.length, sha256: hash('physical archive')});
  const calls: string[][] = readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(args => args[2]), ['pg_basebackup', 'pg_verifybackup', 'pg_basebackup', 'pg_verifybackup', 'tar']);
  assert.deepEqual(calls[2], ['exec', 'owned', 'pg_basebackup', '-U', 'fukulow', '-D', '/tmp/backfill', '-X', 'stream']);
});
