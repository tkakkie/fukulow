import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSource } from '../d3r/path.ts';
import { manifestFile as movingManifest } from '../d3r/manifest.ts';
import { hash } from '../manifest.ts';
import { full } from './design.ts';
import { loadManifest, manifestFile, verifyProduct } from './manifest.ts';
import { options } from './options.ts';
import { postgresArgs } from './postgres-settings.ts';

test('the independent Phase A manifest pins sources, settings and registered workloads', () => {
  const {frozen} = loadManifest();
  assert.equal(frozen.version, 28);
  assert.equal(frozen.postgres.required.autovacuum, 'on');
  assert.deepEqual(frozen.postgres.settings, {max_wal_size: '8GB'});
  assert.deepEqual(postgresArgs, ['-c', 'max_wal_size=8GB']);
  assert.equal(frozen.queries.length, 23);
  assert.equal(full.clients * full.transactions, 100);
  for (const path of ['load/seed.ts', 'load/throughput.ts', 'load/search-m1.ts', 'load/search-m1-results.ts',
    'load/search-engines/manifest-v18.json', 'load/search-engines/d3r/backfill.ts', 'load/dms-storage.ts',
    'load/search-engines/d3r-churn/run.ts', 'load/search-engines/d3r-churn/session.ts',
    'load/search-engines/d3r-churn/search-scope.ts',
    'server/migrations/202611260620_create_from_messages.sql']) {
    assert.ok(frozen.sourceHashes.some(source => source.path === path), path);
  }
  assert.ok(!frozen.sourceHashes.some(({path}) => path === movingManifest));
  const tampered = JSON.parse(readSource(manifestFile));
  tampered.frozen.phases.seed++;
  assert.throws(() => loadManifest(JSON.stringify(tampered)), /content hash mismatch/);
  tampered.sha256 = hash(JSON.stringify(tampered.frozen));
  assert.throws(() => loadManifest(JSON.stringify(tampered)), /source hashes differ/);
});

test('v28 preserves the v27 experiment settings and repins only the W1 drop telemetry harness sources', () => {
  const {version, sourceHashes, ...settings} = loadManifest().frozen;
  const prior = JSON.parse(readSource(manifestFile.replace('v28.json', 'v27.json'))).frozen;
  const {version: priorVersion, sourceHashes: priorHashes, ...priorSettings} = prior;
  assert.equal(version, priorVersion + 1);
  assert.deepEqual(settings, priorSettings);
  const priorByPath = new Map<string, string>(priorHashes.map(({path, sha256}: {path: string; sha256: string}) => [path, sha256]));
  assert.deepEqual(sourceHashes.filter(({path, sha256}) => priorByPath.get(path) !== sha256).map(({path}) => path),
    ['drop-context.ts', 'manifest.ts', 'run.ts', 'send-series.ts', 'send.ts', 'windows.ts'].map(file => `load/search-engines/d3r-churn/${file}`));
  assert.equal(sourceHashes.length, priorByPath.size + 2);
});

test('the merged checkout still uses the pinned product migration and Search inputs', () => verifyProduct());

test('full-size modes refuse --messages and formal refuses without the launcher', () => {
  const out = resolve(tmpdir(), 'churn-formal-no-launch');
  const args = ['--formal', `--out=${out}`, '--app-image=sha256:' + '0'.repeat(64)];
  assert.throws(() => options([...args, '--messages=100']), /smoke only/);
  const env = {...process.env};
  for (const name of ['FUKULOW_HOST_BUSY', 'FUKULOW_LAUNCH_JOB', 'FUKULOW_LAUNCH_SESSION']) delete env[name];
  const run = spawnSync(process.execPath, ['load/search-engines/d3r-churn/run.ts', ...args], {cwd: fileURLToPath(new URL('../../../', import.meta.url)), env, encoding: 'utf8'});
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Phase A INVALID: Caller must hold runs\/HOST-BUSY/);
});
