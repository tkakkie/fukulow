import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSource } from '../d3r/path.ts';
import { hash } from '../manifest.ts';
import { full } from './design.ts';
import { git, loadManifest, manifestFile, verifyProduct } from './manifest.ts';
import { options } from './options.ts';
import { postgresArgs } from './postgres-settings.ts';

test('the independent Phase A manifest pins sources, settings and registered workloads', () => {
  const {frozen} = loadManifest();
  assert.equal(frozen.version, 34);
  assert.equal(frozen.postgres.required.autovacuum, 'on');
  assert.deepEqual(frozen.postgres.settings, {max_wal_size: '8GB'});
  assert.deepEqual(postgresArgs, ['-c', 'max_wal_size=8GB']);
  assert.equal(frozen.queries.length, 23);
  assert.equal(full.clients * full.transactions, 100);
  for (const path of ['load/seed.ts', 'load/throughput.ts', 'load/search-m1.ts', 'load/search-m1-results.ts',
    'load/search-engines/manifest-v31.json', 'load/search-engines/manifest-d3r-leak-v35.json',
    'load/search-engines/d3r/backfill.ts', 'load/dms-storage.ts', 'server/src/messages/search/page.sql',
    'server/src/messages/search/edit_terms.sql',
    'load/search-engines/d3r-churn/run.ts', 'load/search-engines/d3r-churn/session.ts',
    'load/search-engines/d3r-churn/search-scope.ts',
    'server/migrations/202611260620_create_from_messages.sql']) {
    assert.ok(frozen.sourceHashes.some(source => source.path === path), path);
  }
  const tampered = JSON.parse(readSource(manifestFile));
  tampered.frozen.phases.seed++;
  assert.throws(() => loadManifest(JSON.stringify(tampered)), /content hash mismatch/);
  tampered.sha256 = hash(JSON.stringify(tampered.frozen));
  assert.throws(() => loadManifest(JSON.stringify(tampered)), /source hashes differ/);
});

test('v28 preserves the v27 experiment settings and repins only the W1 drop telemetry harness sources', () => {
  const {version, sourceHashes, ...settings}: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v28.json')).frozen;
  const prior = JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v27.json')).frozen;
  const {version: priorVersion, sourceHashes: priorHashes, ...priorSettings} = prior;
  assert.equal(version, priorVersion + 1);
  assert.deepEqual(settings, priorSettings);
  const priorByPath = new Map<string, string>(priorHashes.map(({path, sha256}: {path: string; sha256: string}) => [path, sha256]));
  assert.deepEqual(sourceHashes.filter(({path, sha256}) => priorByPath.get(path) !== sha256).map(({path}) => path),
    ['drop-context.ts', 'manifest.ts', 'run.ts', 'send-series.ts', 'send.ts', 'windows.ts'].map(file => `load/search-engines/d3r-churn/${file}`));
  assert.equal(sourceHashes.length, priorByPath.size + 2);
});

test('v29 preserves the v28 experiment settings with the approved Search and schema inputs', () => {
  const {version, sourceCommit, migrations, sourceHashes, ...settings}: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v29.json')).frozen;
  const prior: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v28.json')).frozen;
  const {version: priorVersion, sourceCommit: priorCommit, migrations: priorMigrations,
    sourceHashes: priorHashes, ...priorSettings} = prior;
  assert.equal(version, priorVersion + 1);
  assert.equal(sourceCommit, 'c09cb93ad58d20330635509f0e412ff2915bfa1c');
  assert.deepEqual(settings, priorSettings);
  assert.deepEqual(migrations, [...priorMigrations,
    'server/migrations/202611280001_messages_no_delete.sql',
    'server/migrations/202612010001_receipt_discovery_organizations.sql',
  ]);
  const currentByPath = new Map(sourceHashes.map(({path, sha256}) => [path, sha256]));
  const priorByPath = new Map(priorHashes.map(({path, sha256}) => [path, sha256]));
  assert.deepEqual([...priorByPath.keys()].filter(path => !currentByPath.has(path)), ['load/search-engines/manifest-v18.json']);
  assert.deepEqual(sourceHashes.filter(({path, sha256}) => priorByPath.get(path) !== sha256).map(({path}) => path), [
    '.gitattributes', 'Dockerfile', 'Makefile', 'deploy/db-grants.sql',
    'load/pool-stats-schema.ts', 'load/revocation-holds-log.ts',
    'load/search-engines/d3r-churn/design.ts', 'load/search-engines/d3r-churn/manifest.ts',
    'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/manifest.ts',
    'load/search-engines/manifest-d3r-leak-v35.json', 'load/search-engines/manifest-v31.json',
    'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', 'load/seed.ts', 'scripts/third-party-notices.ts',
    'server/migrations/202611280001_messages_no_delete.sql', 'server/migrations/202612010001_receipt_discovery_organizations.sql',
    'server/src/auth.rs', 'server/src/database.rs', 'server/src/database/context.rs', 'server/src/main.rs',
    'server/src/messages/search.rs', 'server/src/messages/search/d3r.rs', 'server/src/messages/search/page.sql',
  ]);
});

test('v30 preserves the v29 experiment settings and repins the diagnostics changes', () => {
  const {version, sourceHashes, ...settings}: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v30.json')).frozen;
  const prior: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v29.json')).frozen;
  const {version: priorVersion, sourceHashes: priorHashes, ...priorSettings} = prior;
  assert.equal(version, priorVersion + 1);
  assert.deepEqual(settings, priorSettings);
  assert.deepEqual(sourceHashes.map(({path}) => path), priorHashes.map(({path}) => path));
  assert.deepEqual(sourceHashes.filter(({sha256}, i) => sha256 !== priorHashes[i].sha256).map(({path}) => path),
    ['cluster.ts', 'manifest.ts', 'run.ts', 'snapshot.ts'].map(file => `load/search-engines/d3r-churn/${file}`));
});

test('v31 preserves the v30 experiment settings and repins only MODEL Edit term maintenance', () => {
  const {version, sourceHashes, ...settings}: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v31.json')).frozen;
  const prior: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v30.json')).frozen;
  const {version: priorVersion, sourceHashes: priorHashes, ...priorSettings} = prior;
  assert.equal(version, priorVersion + 1);
  assert.deepEqual(settings, priorSettings);
  const productSql = 'server/src/messages/search/edit_terms.sql';
  assert.deepEqual(sourceHashes.filter(({path}) => path !== productSql).map(({path}) => path),
    priorHashes.map(({path}) => path));
  const priorByPath = new Map(priorHashes.map(({path, sha256}) => [path, sha256]));
  assert.deepEqual(sourceHashes.filter(({path, sha256}) => priorByPath.get(path) !== sha256).map(({path}) => path), [
    'load/search-engines/d3r-churn/manifest.ts',
    'load/search-engines/d3r-churn/model.ts',
    productSql,
  ]);
  assert.equal(git('rev-parse', `1dc00cbc:${productSql}`), 'f51a9780b316117bd5d3c6253a1500243895b29b');
});

test('v32 registers 16 MODEL sessions and repins the diagnostic harness changes', () => {
  const {version, phases, sourceHashes, ...settings}: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v32.json')).frozen;
  const prior: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v31.json')).frozen;
  const {version: priorVersion, phases: priorPhases, sourceHashes: priorHashes, ...priorSettings} = prior;
  assert.equal(version, priorVersion + 1);
  assert.equal(priorPhases.modelSessions, 8);
  assert.deepEqual(phases, {...priorPhases, modelSessions: 16});
  assert.deepEqual(settings, priorSettings);
  const directory = 'load/search-engines/d3r-churn/';
  assert.deepEqual(sourceHashes.filter(({path}) => path !== `${directory}model-timing.ts`).map(({path}) => path),
    priorHashes.map(({path}) => path));
  const priorByPath = new Map(priorHashes.map(({path, sha256}) => [path, sha256]));
  assert.deepEqual(sourceHashes.filter(({path, sha256}) => priorByPath.get(path) !== sha256).map(({path}) => path),
    ['design.ts', 'manifest.ts', 'model-timing.ts', 'model.ts', 'report.ts', 'worker.ts'].map(file => directory + file));
});

test('the merged checkout still uses the pinned product migration and Search inputs', () => {
  git('merge-base', '--is-ancestor', loadManifest().frozen.sourceCommit, 'HEAD');
  verifyProduct();
});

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

test('v33 preserves the registered v32 experiment with the approved pin and scheduling changes', () => {
  const {version, sourceCommit, migrations, sourceHashes, w1Vus, catchUpRate, pgDiagnostics, ...settings}:
    ReturnType<typeof loadManifest>['frozen'] = JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v33.json')).frozen;
  const old: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v32.json')).frozen;
  const {version: oldVersion, sourceCommit: oldCommit, migrations: oldMigrations, sourceHashes: oldHashes, ...oldSettings} = old;
  assert.equal(version, oldVersion + 1);
  assert.equal(sourceCommit, '0f599041506b523650a378130c5d6a64858a2cce');
  assert.deepEqual(settings, oldSettings);
  assert.equal(w1Vus, 100);
  assert.equal(catchUpRate, 60);
  assert.equal(pgDiagnostics.intervalMs, 1000);
  assert.deepEqual(migrations, [...oldMigrations,
    'server/migrations/202612050001_reactions.sql',
    'server/migrations/202612050002_reactor_pages.sql',
    'server/migrations/202612070001_drop_search_maintenance_index.sql',
    'server/migrations/202612080001_message_edit_delete.sql',
  ]);
  for (const path of [...migrations, 'openapi.json', 'web/src/api-schema.d.ts', 'deploy/db-grants.sql',
    'server/src/messages/search/edit_terms.sql', 'server/src/messages/search/delete_terms.rs',
    'server/src/messages/edit/storage.rs', 'server/src/messages/delete/storage.rs']) {
    const source: string = execFileSync('git', ['show', `${sourceCommit}:${path}`],
      {cwd: new URL('../../../', import.meta.url), encoding: 'utf8', timeout: 10_000});
    assert.equal(sourceHashes.find(source => source.path === path)?.sha256, hash(source), path);
  }
});

test('v34 preserves every v33 experiment setting with the product repin and report-only diagnostics', () => {
  const {version, sourceCommit, migrations, sourceHashes, ...settings} = loadManifest().frozen;
  const prior: ReturnType<typeof loadManifest>['frozen'] =
    JSON.parse(readSource('load/search-engines/manifest-d3r-churn-v33.json')).frozen;
  const {version: priorVersion, sourceCommit: priorCommit, migrations: priorMigrations,
    sourceHashes: priorHashes, ...priorSettings} = prior;
  assert.equal(version, priorVersion + 1);
  assert.equal(sourceCommit, '76a136291a3d351f77e83c29522f643072321179');
  assert.deepEqual(settings, priorSettings);
  const addedMigrations = [
    'server/migrations/202612090001_unread_snapshots.sql',
    'server/migrations/202612090002_unread_snapshot_maintenance.sql',
    'server/migrations/202612090003_unread_snapshot_recount.sql',
    'server/migrations/202612090004_unread_snapshot_gc.sql',
    'server/migrations/202612090005_unread_position_grants.sql',
  ];
  assert.deepEqual(migrations, [...priorMigrations, ...addedMigrations]);
  const churn = 'load/search-engines/d3r-churn/';
  const diagnosticPaths = ['diagnostic-artifact.ts', 'event-loop-delay.ts', 'manifest.ts', 'model-dispatch-diagnostic.ts',
    'model-schedule.ts', 'model-session-timing.ts', 'model.ts', 'pg-diagnostics-session.ts', 'pg-diagnostics.ts',
    'session.ts', 'windows.ts', 'worker.ts'].map(file => churn + file);
  const repinPaths = ['design.ts', 'fixture-inputs.ts', 'fixture.ts', 'product.ts'].map(file => churn + file);
  const priorByPath = new Map(priorHashes.map(({path, sha256}) => [path, sha256]));
  const currentPaths = new Set(sourceHashes.map(({path}) => path));
  assert.deepEqual([...priorByPath.keys()].filter(path => !currentPaths.has(path)), ['server/tests/auth.rs']);
  assert.deepEqual(sourceHashes.filter(({path, sha256}) => priorByPath.get(path) !== sha256).map(({path}) => path), [
    ...diagnosticPaths, ...repinPaths, ...addedMigrations,
    '.gitattributes', 'deploy/db-grants.sql',
    'load/launcher/rehearsal-gate.ts', 'load/move/breakdown-plan.ts', 'load/move/diagnostic-mode.ts',
    'load/move/run-selection.ts', 'load/pool-before-after-summary.ts', 'load/pool-stats-schema.ts',
    'load/revocation-holds-log.ts', 'load/revocation-holds-trace.ts',
    'load/search-engines/d3r-leak/arms.ts', 'load/search-engines/d3r-leak/cluster.ts', 'load/search-engines/d3r-leak/design.ts',
    'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/engine.ts',
    'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts', 'load/search-engines/d3r/session.ts',
    'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', 'load/slice5/ubuntu-options.ts',
    'server/src/auth.rs', 'server/src/auth/error.rs', 'server/src/lib.rs', 'server/src/main.rs', 'server/src/messages/search.rs',
    'server/tests/auth/credentials.rs', 'server/tests/auth/support.rs',
  ].sort());
});
