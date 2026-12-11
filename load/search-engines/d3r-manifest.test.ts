import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { hash, settings, snapshot as baseSnapshot } from './manifest.ts';
import { argumentsForPostgres, deleteTermsSource, editTermsSource, loadManifest, removedSettings } from './d3r/manifest.ts';
import { productionPath, sources } from './d3r/path.ts';
import { searchTables } from './d3r/rls.ts';

test('the current d3r manifest freezes the approved settings and every production migration', () => {
  const {sha256, frozen} = loadManifest();
  const baseline = baseSnapshot();
  assert.equal(sha256, hash(JSON.stringify(frozen)));
  assert.equal(frozen.image, 'postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42');
  assert.deepEqual(frozen.performance, {
    ...Object.fromEntries(Object.entries(baseline.performance).filter(([key]) =>
      !['order', 'writeTransactions', 'writeWarmTransactions'].includes(key))),
  });
  assert.equal(frozen.queryPath.history, 'full');
  assert.equal(frozen.queryPath.role, 'fukulow_app');
  assert.equal(frozen.queryPath.pageSize, 20);
  assert.deepEqual(frozen.setup.forceSearchRls.split('\n'),
    searchTables.map(table => `ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`));
  assert.deepEqual(frozen.generator, baseline.generator);
  assert.deepEqual(frozen.settings, Object.fromEntries(Object.entries(settings).filter(([name]) => !(name in removedSettings))));
  assert.ok(Object.values(frozen.removedSettings).every(reason => reason.length > 0));
  assert.equal(argumentsForPostgres.length, 1 + (Object.keys(frozen.settings).length - 1) * 2);
  assert.equal(argumentsForPostgres.some(arg => arg.includes('pgroonga')), false);
  assert.deepEqual(frozen.migrations, readdirSync(new URL('../../server/migrations/', import.meta.url))
    .filter(name => name.endsWith('.sql')).sort().map(name => 'server/migrations/' + name));
  for (const [path, digest] of Object.entries(productionPath().hashes)) {
    assert.equal(frozen.sourceHashes.find(source => source.path === path)?.sha256, digest);
  }
  const {version, sourceHashes, ...conditions} = pinnedV25().frozen;
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV24().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.channelVisibility].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts', sources.channels, sources.channelVisibility]);

  const {version: v26Version, sourceHashes: v26Sources, ...v26Conditions} = pinnedV26().frozen;
  assert.equal(v26Version, version + 1);
  assert.deepEqual(v26Conditions, conditions);
  assert.deepEqual(v26Sources.map(source => source.path), sourceHashes.map(source => source.path));
  const v25Hashes = new Map(sourceHashes.map(source => [source.path, source.sha256]));
  assert.deepEqual(v26Sources.filter(source => v25Hashes.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.channels, sources.channelVisibility]);
});

function pinnedV27(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v27.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '0d8d5cc951f0dbdc71fe6ecf60ce8aaf28f84587010f54a29ca4f6ef55f091dc');
  const v27 = JSON.parse(text);
  assert.equal(v27.sha256, '9739b647b3c285ba9afa19f820ea3bc0584da0fafd9850830355a12936465da5');
  assert.equal(v27.sha256, hash(JSON.stringify(v27.frozen)));
  return v27;
}

function pinnedV28(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v28.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '095a908201ca5bb29486ca9b04768c98809d5bd890b2e4d26865200994f1e31a');
  const v28 = JSON.parse(text);
  assert.equal(v28.sha256, hash(JSON.stringify(v28.frozen)));
  return v28;
}

function pinnedV29(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v29.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '578bf07af560233b7688a4699f8e045ea4a22b9cd550f6ad77b17c8499726f27');
  const v29 = JSON.parse(text);
  assert.equal(v29.sha256, hash(JSON.stringify(v29.frozen)));
  return v29;
}

function pinnedV30(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v30.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '9e85297ad4906a7d1092bc213f83a1dfa935cc4835071a6d67e355804ba91e07');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV31(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v31.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '953ee7a9cac2b023f8eff91c00e670358b27d85348235b23da616dcfd96b3dbf');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV32(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v32.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '71ab2459ee0a5ea0b3fe1cb83bc3f5ea5ef94855b23ffcf226230b16589b1b19');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV33(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v33.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '275fca73dc1d4fe4f7dfdc1862597b4d5046437df49a0c27f55cbfa82e7f3846');
  const doc = JSON.parse(text);
  assert.equal(doc.frozen.version, 33);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV34(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v34.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '90f9421f86c01cfbba63ef55e0e4e8910cb8dcf5209f957551a944741ab2e8f0');
  const doc = JSON.parse(text);
  assert.equal(doc.frozen.version, 34);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV35(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v35.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '2b2ec92bd715e65e42113b29f062f3b2b7d832788e6a3e609cfa32a3d515d613');
  const doc = JSON.parse(text);
  assert.equal(doc.frozen.version, 35);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV36(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v36.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'dae51a2fc662274205cbea345935ca549b2c7f40d22d87dd40a17200f1d3af06');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV37(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v37.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'd6642c83d88f510c3920f44226fc4556736199b49212ae95aa4cca5be00576fe');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV38(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v38.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '46615a02e894a9d71a7845f0bfa6b0776a2f62ee0138a3a7e74e472e210283d4');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV39(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v39.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '041df59c3bbc8dcbd68591d8369f9b23c024a1415d3c2e51e2a6694668e53a30');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV40(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v40.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '087cae827a0ce14dc9237dd0918fad4af724625c68e30cbb6ed4b7def1b9b4f5');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV41(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v41.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '5b8e5f91239ba91802bc68f4b77069812077cf8cfd8f0acbde31f73f636e92a8');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV42(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v42.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '72f6447c0a35d377ee23f9b1cea1c918fd2261ded8ce647d26201289ceafa2f5');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV43(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v43.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'e07d74bbe6f50d30048be89f500318172eda4612f92395b8210c1e99dcb28732');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV44(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v44.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'ba5fc614e6916e41a0662e361274cdb2a6d4d1b026d1f0b4399c4b401a29edf4');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV45(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v45.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '24e258c3cc7225d6c1a17596bab293537d5af57653aad397bdc2182e1ad09b7b');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV46(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v46.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '061f7f9e1f95d231e1c0d86c162b99e84d8b684df340932337270fbe733c440d');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV47(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v47.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '6b8c655f4e0d14a196542bf20b68a1fec66bb2cde87821753335704fb915d5f2');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV48(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v48.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'fc871acec1ddc9ec857121e3132f42fe6aa510261dd86185f036b968a349d798');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV49(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v49.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '208f54051395fc876d113b195d6440c70250451ff7d3e62dafd7bf0e0bcb4a65');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV50(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v50.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '1f092a5cf4d09eee2035c9cbd4cc72e8c35ab604fe65467bd024736023152654');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV51(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v51.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '3b1bd92620dc92623d838ca482eb0e580d41248be710bd8c55ba6f846517b796');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV52(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v52.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'cdca277205e833ad8acee46276bb6c2901c102104f451ab7c9f7c3c8a38c8c0e');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV53(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v53.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '4b98fc90554aed9232987677d84c0663327f49b905fb17b90a08a0b0b474f560');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV54(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v54.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '0236dd0cf704458d93dca0fd8815455291fb264445e2d06a2937c0b144f2af63');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV55(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v55.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '34ebdc8d2af8a639323ca82c86258f4f98109fb76f971366dc2192c0a2caf48d');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV56(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v56.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '4b4555a8f0cc042942c91266810a620d90509bdf9f7bbf2c118e5cb0bab4be84');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV57(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('./manifest-v57.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'a2c4d34a795e40fb2d0219f3a3f3d54d45713445d4f325167c2d9a488a47b95f');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

test('v58 adds Channel descriptions with v57 run conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = loadManifest().frozen;
  const {version: previousVersion, date: previousDate, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV57();
  const migration = 'server/migrations/202612110005_channel_description.sql';
  assert.deepEqual([previousVersion, version], [57, 58]);
  assert.equal(date, previousDate);
  assert.deepEqual(migrations, [...previousMigrations, migration]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', migration, sources.channels]);
});

test('v57 adds Attachment download with v56 run conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV57();
  const {version: previousVersion, date: previousDate, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV56();
  const migration = 'server/migrations/202612110004_attachment_download.sql';
  assert.deepEqual([previousVersion, version], [56, 57]);
  assert.equal(date, previousDate);
  assert.deepEqual(migrations, [...previousMigrations, migration]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', migration, 'server/src/auth.rs', 'server/src/channels.rs',
      'server/src/channels/visibility.rs']);
});

test('v56 adds Attachment upload with v55 run conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV56();
  const {version: previousVersion, date: previousDate, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV55();
  const migration = 'server/migrations/202612110003_attachment_upload.sql';
  assert.deepEqual([previousVersion, version], [55, 56]);
  assert.equal(date, previousDate);
  assert.deepEqual(migrations, [...previousMigrations, migration]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', migration]);
});

test('v55 adds Attachment storage after Saved Messages with v54 run conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV55();
  const {version: previousVersion, date: previousDate, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV54();
  const migration = 'server/migrations/202612110002_attachment_storage.sql';
  assert.deepEqual([previousVersion, version], [54, 55]);
  assert.equal(date, previousDate);
  assert.equal(previousMigrations.at(-1), 'server/migrations/202612110001_saved_messages.sql');
  assert.deepEqual(migrations, [...previousMigrations, migration]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', migration]);
});

test('v54 pins Saved Messages sources with v53 run conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV54();
  const {version: previousVersion, date: previousDate, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV53();
  const migration = 'server/migrations/202612110001_saved_messages.sql';
  assert.deepEqual([previousVersion, version], [53, 54]);
  assert.deepEqual([previousDate, date], ['2026-12-09', '2026-12-11']);
  assert.deepEqual(migrations, [...previousMigrations, migration]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', migration, sources.channels, sources.channelVisibility]);
});

test('v53 pins read-position grants with v52 run conditions', () => {
  const {version, migrations, sourceHashes, ...conditions} = pinnedV53();
  const {version: previousVersion, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV52();
  const migration = 'server/migrations/202612090005_unread_position_grants.sql';
  assert.deepEqual([previousVersion, version], [52, 53]);
  assert.deepEqual(migrations, [...previousMigrations, migration]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', migration]);
});

test('v52 pins the stored Unread snapshot density cutoff with v51 run conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV52();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV51();
  assert.deepEqual([previousVersion, version], [51, 52]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'server/migrations/202612090001_unread_snapshots.sql',
      'server/migrations/202612090002_unread_snapshot_maintenance.sql']);
});

test('v51 pins the reviewed Unread snapshot migrations with v50 run conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV51();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV50();
  assert.deepEqual([previousVersion, version], [50, 51]);
  assert.deepEqual([previousDate, date], ['2026-12-08', '2026-12-09']);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path), [
    'load/search-engines/d3r/manifest.ts', 'server/migrations/202612090001_unread_snapshots.sql',
    'server/migrations/202612090004_unread_snapshot_gc.sql',
  ]);
});

test('v50 pins the Unread snapshot migrations and grants with v49 run conditions', () => {
  const {version, sourceHashes, migrations, ...conditions} = pinnedV50();
  const {version: previousVersion, sourceHashes: previousSources, migrations: previousMigrations, ...previousConditions} = pinnedV49();
  const added = [
    'server/migrations/202612090001_unread_snapshots.sql',
    'server/migrations/202612090002_unread_snapshot_maintenance.sql',
    'server/migrations/202612090003_unread_snapshot_recount.sql',
    'server/migrations/202612090004_unread_snapshot_gc.sql',
  ];
  assert.deepEqual([previousVersion, version], [49, 50]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(migrations, [...previousMigrations, ...added]);
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), ...added].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', ...added]);
});

test('v49 pins the AppState auth wiring with v48 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV49();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV48();
  assert.deepEqual([previousVersion, version], [48, 49]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.auth].sort());
});

test('v48 pins the typed API errors with v47 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV48();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV47();
  assert.deepEqual([previousVersion, version], [47, 48]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.auth, sources.authError, sources.search].sort());
});

test('v47 pins the Edit Search writer with v46 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV47();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV46();
  assert.deepEqual([previousVersion, version], [46, 47]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.channels, sources.engine, sources.search].sort());
});

test('v46 pins the Delete Search writer with v45 schema and run conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV46();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV45();
  assert.deepEqual([previousVersion, version], [45, 46]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), deleteTermsSource].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.channels, sources.search, deleteTermsSource].sort());
});

test('v45 records the Member and Organization query move with v44 run conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV45();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV44();
  assert.deepEqual([previousVersion, version], [44, 45]);
  assert.equal(date, previousDate);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.memberQueries, sources.organizations].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts', sources.auth,
      sources.memberQueries, sources.organizations, sources.channelVisibility]);
});

test('v44 records the Session extractor split with v43 run conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV44();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV43();
  assert.equal(version, previousVersion + 1);
  assert.equal(date, previousDate);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.organizationAuth].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts', sources.auth, sources.organizationAuth]);
});

test('v43 pins the Message Edit and Delete migration with the same run conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV43();
  const {date: previousDate, migrations: previousMigrations, sourceHashes: previousSources,
    version: previousVersion, ...previousConditions} = pinnedV42();
  assert.deepEqual([previousVersion, version], [42, 43]);
  assert.deepEqual([previousDate, date], ['2026-12-08', '2026-12-08']);
  assert.deepEqual(conditions, previousConditions);
  const migration = 'server/migrations/202612080001_message_edit_delete.sql';
  assert.deepEqual(migrations, [...previousMigrations, migration].sort());
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), migration].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', migration, sources.search]);
});

test('v42 records the auth handler split with v41 run conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV42();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV41();
  assert.equal(version, previousVersion + 1);
  assert.equal(date, previousDate);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.authIdentity].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts', sources.auth,
      sources.authError, sources.authIdentity]);
});

test('v41 records the auth split with v40 run conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV41();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV40();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-12-07', '2026-12-08']);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.authCredential, sources.authError].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts', sources.auth,
      sources.authCredential, sources.authError]);
});

test('v40 records the index drop and Edit statement with v39 run conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV40();
  const {version: previousVersion, date: previousDate, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV39();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-12-05', '2026-12-07']);
  assert.deepEqual(conditions, previousConditions);
  const migration = 'server/migrations/202612070001_drop_search_maintenance_index.sql';
  assert.deepEqual(migrations, [...previousMigrations, migration].sort());
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), migration, editTermsSource].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/session.ts',
      migration, sources.search, sources.engine, editTermsSource]);
});

test('v39 records the Reactor page migration with v38 conditions', () => {
  const {version, migrations, sourceHashes, ...conditions} = pinnedV39();
  const {version: previousVersion, migrations: previousMigrations, sourceHashes: previousSources,
    ...previousConditions} = pinnedV38();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  const added = 'server/migrations/202612050002_reactor_pages.sql';
  assert.deepEqual(migrations, [...previousMigrations, added].sort());
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), added].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', added]);
});

test('v38 records the Reaction write sources with v37 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV38();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV37();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'server/src/auth.rs', 'server/src/channels.rs', 'server/src/channels/visibility.rs']);
});

test('v37 records the Reaction migration with v36 conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV37();
  const {version: previousVersion, date: previousDate, migrations: previousMigrations,
    sourceHashes: previousSources, ...previousConditions} = pinnedV36();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-12-04', '2026-12-05']);
  assert.deepEqual(conditions, previousConditions);
  const added = 'server/migrations/202612050001_reactions.sql';
  assert.deepEqual(migrations, [...previousMigrations, added].sort());
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), added].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', added]);
});

test('v36 records the Startup and initial Timeline split with v35 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV36();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV35();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.channels]);
});

test('v35 records consolidated send preflight and pre-charge 503 with v34 conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV35();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV34();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-12-04', '2026-12-04']);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.auth, sources.channels, sources.channelVisibility]);
});

test('v34 records the send Auth pool split with v33 conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV34();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV33();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-12-03', '2026-12-04']);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.auth]);
});

test('v33 records scoped driving-term selection with v32 conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV33();
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV32();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-12-02', '2026-12-03']);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/engine.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      sources.engine, sources.page]);
});

test('v32 records the Edit term diff with v31 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV32();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV31();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.search, sources.engine]);
});

test('v31 records the bounded Search merge with v30 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV31();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV30();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.page]);
});

test('v30 records measured sign-in scope with v29 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV30();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV29().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.auth]);
});

test('v29 records the Rust send term writer with v28 conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV29().frozen;
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV28().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-12-01', '2026-12-02']);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', sources.search, sources.engine]);
});

test('v28 records receipt discovery with v27 conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV28().frozen;
  const {version: previousVersion, date: previousDate, migrations: previousMigrations,
    sourceHashes: previousSources, ...previousConditions} = pinnedV27().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-11-30', '2026-12-01']);
  assert.deepEqual(conditions, previousConditions);
  const added = 'server/migrations/202612010001_receipt_discovery_organizations.sql';
  assert.deepEqual(migrations, [...previousMigrations, added].sort());
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), added].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts',
      'load/search-engines/summarize.ts', added, sources.context]);
});

test('v27 records pre-lock send term extraction and reference backfill with v26 conditions', () => {
  const {version, date, sourceHashes, ...conditions} = pinnedV27().frozen;
  const {version: previousVersion, date: previousDate, sourceHashes: previousSources, ...previousConditions} = pinnedV26().frozen;
  assert.equal(version, previousVersion + 1);
  assert.equal(previousDate, '2026-11-28');
  assert.equal(date, '2026-11-30');
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/manifest.ts', sources.search, sources.engine]);
});

test('v14 stays pinned and v15 differs from it only by the rehearsal, the new migration and its sources', () => {
  const v14Text = readFileSync(new URL('./manifest-v14.json', import.meta.url), 'utf8');
  assert.equal(hash(v14Text), '602128371da4975e4a56f2a9e0a5838b0c2a14c4b3f8cd680f3a559ad1b9addd');
  const v14 = JSON.parse(v14Text);
  assert.equal(v14.sha256, 'a7210a32e53b9adacc5fd6951520167ad2171d6f8a6a5b07d3210bdb0f4ba9c5');
  assert.equal(v14.sha256, hash(JSON.stringify(v14.frozen)));
  const {frozen} = pinnedV15();
  const keys = [...new Set([...Object.keys(v14.frozen), ...Object.keys(frozen)])];
  const changed = keys.filter(key => JSON.stringify(v14.frozen[key]) !== JSON.stringify((frozen as Record<string, unknown>)[key]));
  assert.deepEqual(changed.sort(), ['migrations', 'rehearsal', 'sourceHashes', 'version']);
  for (const key of ['generator', 'node', 'image', 'shmBytes', 'settings', 'removedSettings', 'sessionPolicy', 'setup',
    'queryPath', 'performance', 'smoke', 'timing', 'criteria']) assert.deepEqual((frozen as Record<string, unknown>)[key], v14.frozen[key], key);
  assert.equal(v14.frozen.version, 14);
  assert.equal(frozen.version, 15);
  assert.equal(v14.frozen.rehearsal, undefined);
  assert.deepEqual(frozen.rehearsal, {label: 'REHEARSAL / NON-EVALUATION', performance: {rounds: 1},
    evidence: 'never; only completeness against the formal checks is recorded'});
  const added = 'server/migrations/202611221100_unread_counts.sql';
  assert.deepEqual(frozen.migrations, [...v14.frozen.migrations, added].sort());
  const before = new Map<string, string>(v14.frozen.sourceHashes.map((s: {path: string; sha256: string}) => [s.path, s.sha256]));
  assert.ok([...before.keys()].every(path => frozen.sourceHashes.some(source => source.path === path)));
  assert.deepEqual(frozen.sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path), [
    'load/search-engines/d3r/acceptance.ts', 'load/search-engines/d3r/headroom.ts', 'load/search-engines/d3r/labels.ts',
    'load/search-engines/d3r/manifest.ts',
    'load/search-engines/d3r/run.ts', 'load/search-engines/d3r/snapshot.ts', added]);
});

function pinnedV15(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v15.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '1130166b3d772080a2db37da3c03b9c1f71586a39550e78b52f740e35600c1cd');
  const v15 = JSON.parse(text);
  assert.equal(v15.sha256, 'e28d1b584f2e27544ab967ee21f1dd0e0f42c0d3a1c51fbb5c8a92a7b51e1b66');
  assert.equal(v15.sha256, hash(JSON.stringify(v15.frozen)));
  return v15;
}

test('v15 stays pinned and v16 differs from it only by the date, the new migration and its sources', () => {
  const v15 = pinnedV15();
  const {frozen} = pinnedV16();
  const keys = [...new Set([...Object.keys(v15.frozen), ...Object.keys(frozen)])];
  const changed = keys.filter(key => JSON.stringify((v15.frozen as Record<string, unknown>)[key]) !== JSON.stringify((frozen as Record<string, unknown>)[key]));
  assert.deepEqual(changed.sort(), ['date', 'migrations', 'sourceHashes', 'version']);
  assert.equal(v15.frozen.version, 15);
  assert.equal(frozen.version, 16);
  const added = 'server/migrations/202611221101_topics_page.sql';
  assert.deepEqual(frozen.migrations, [...v15.frozen.migrations, added].sort());
  const before = new Map<string, string>(v15.frozen.sourceHashes.map((s: {path: string; sha256: string}) => [s.path, s.sha256]));
  assert.ok([...before.keys()].every(path => frozen.sourceHashes.some(source => source.path === path)));
  assert.deepEqual(frozen.sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', added]);
});

function pinnedV16(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v16.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '97a26dd8fd50182108fb5b4974aa8857af42c48a3bb05bfa765409296bf6eef5');
  const v16 = JSON.parse(text);
  assert.equal(v16.sha256, '539a25e180192a1bd542c822abdd02546f711df90223699103d8d84622892088');
  assert.equal(v16.sha256, hash(JSON.stringify(v16.frozen)));
  return v16;
}

function pinnedV17(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v17.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '2753a5aacfffe7fc974baa4b9ae52275540ae2ab110558c1bf0bc5959c987195');
  const v17 = JSON.parse(text);
  assert.equal(v17.sha256, 'd096806e8cedfcbc20e8b638c9f6aad9494908e7603f15d11b724de8a47b3f03');
  assert.equal(v17.sha256, hash(JSON.stringify(v17.frozen)));
  return v17;
}

test('v16 stays pinned and v17 differs from it only by the new migration and its sources', () => {
  const v16 = pinnedV16();
  const {frozen} = pinnedV17();
  const keys = [...new Set([...Object.keys(v16.frozen), ...Object.keys(frozen)])];
  const changed = keys.filter(key => JSON.stringify((v16.frozen as Record<string, unknown>)[key]) !== JSON.stringify((frozen as Record<string, unknown>)[key]));
  assert.deepEqual(changed.sort(), ['migrations', 'sourceHashes', 'version']);
  assert.equal(v16.frozen.version, 16);
  assert.equal(frozen.version, 17);
  const added = 'server/migrations/202611231100_unread_counts_update_first.sql';
  assert.deepEqual(frozen.migrations, [...v16.frozen.migrations, added].sort());
  const before = new Map<string, string>(v16.frozen.sourceHashes.map((s: {path: string; sha256: string}) => [s.path, s.sha256]));
  assert.ok([...before.keys()].every(path => frozen.sourceHashes.some(source => source.path === path)));
  assert.deepEqual(frozen.sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', added]);
});

function pinnedV18(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v18.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '094587ccf3aee1068fe0d4af7ca72917e3ec000282ada33fa7580617e2bc9454');
  const v18 = JSON.parse(text);
  assert.equal(v18.sha256, 'a038803ee87a8ef066dccef4b88f6f354ddc4ee45e0efa061b92e9492e7c38c8');
  assert.equal(v18.sha256, hash(JSON.stringify(v18.frozen)));
  return v18;
}

test('v18 records the replay and Search 429 sources with v17 conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV18().frozen;
  const {version: previousVersion, date: previousDate, migrations: previousMigrations,
    sourceHashes: previousSources, ...previousConditions} = pinnedV17().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-11-23', '2026-11-27']);
  assert.deepEqual(conditions, previousConditions);
  const added = 'server/migrations/202611260620_create_from_messages.sql';
  assert.deepEqual(migrations, [...previousMigrations, added].sort());
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), added].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path), [
    '.gitattributes', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts',
    'deploy/db-grants.sql', 'server/src/messages/search.rs', added,
  ].sort());
});

function pinnedV19(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v19.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'b53d17065b65c96534bd2f049dee8356a73bdc4224a212e385eafeee53c6c25f');
  const v19 = JSON.parse(text);
  assert.equal(v19.sha256, 'e1daacb402ef6ad4d938634589f189427b38684596f58bf0f6c0fc4702441243');
  assert.equal(v19.sha256, hash(JSON.stringify(v19.frozen)));
  return v19;
}

test('v19 records Message retention with v18 conditions', () => {
  const {version, date, migrations, sourceHashes, ...conditions} = pinnedV19().frozen;
  const {version: previousVersion, date: previousDate, migrations: previousMigrations,
    sourceHashes: previousSources, ...previousConditions} = pinnedV18().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual([previousDate, date], ['2026-11-27', '2026-11-28']);
  assert.deepEqual(conditions, previousConditions);
  const added = 'server/migrations/202611280001_messages_no_delete.sql';
  assert.deepEqual(migrations, [...previousMigrations, added].sort());
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), added].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', added]);
});

function pinnedV20(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v20.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'a844b1b3cfd34eeb40b7eda301e4e3ad7b2fd46a0477848a29d9ec5e42ea3130');
  const v20 = JSON.parse(text);
  assert.equal(v20.sha256, 'b3a47b34bd6b2d587fbe2a30fd6cbcd98da0878052473b8cbabe7b7b254c0907');
  assert.equal(v20.sha256, hash(JSON.stringify(v20.frozen)));
  return v20;
}

test('v20 records the database context refactor with v19 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV20().frozen;
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV19().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'server/src/database/context.rs']);
});

function pinnedV21(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v21.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'ae7f8cac55ee3efaa7ce8d8e2819d1056140a30016c5ebae00c4c60232ce42e1');
  const v21 = JSON.parse(text);
  assert.equal(v21.sha256, 'e48cdeeb9d8da843bb917f184818e6411d4bf8a2bf2cef8de6f34d426f2736e2');
  assert.equal(v21.sha256, hash(JSON.stringify(v21.frozen)));
  return v21;
}

test('v21 records typed API errors with v20 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV21().frozen;
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV20().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'server/src/auth.rs', 'server/src/channels.rs']);
});

function pinnedV22(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v22.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'a450e3662c7d7019143e87f8cbfe3ed4caab9428af362fed7cd1db7865ae4827');
  const v22 = JSON.parse(text);
  assert.equal(v22.sha256, '552de1dfc300dfde84f500d2613ca9b42a40aa0105dbdc1c5b2211ccb22609e6');
  assert.equal(v22.sha256, hash(JSON.stringify(v22.frozen)));
  return v22;
}

test('v22 records the ServeOptions refactor with v21 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV22().frozen;
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV21().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'server/src/auth.rs']);
});

function pinnedV23(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v23.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'ffa26c9be8bd9769211b95f424b8f2d5212054ee5d3e4e808d969f13abecc249');
  const v23 = JSON.parse(text);
  assert.equal(v23.sha256, '8dbc50d689fd27da0ff33da347137553f49859cd97ff84a8e65fb2352a3dfdef');
  assert.equal(v23.sha256, hash(JSON.stringify(v23.frozen)));
  return v23;
}

test('v23 records the transaction connection guard refactor with v22 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV23().frozen;
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV22().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'server/src/database/context.rs']);
});

function pinnedV24(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v24.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '946b9854b817d41e92ca8ef8beb532b0982bb07306ac3a91caa260bbdee3e984');
  const v24 = JSON.parse(text);
  assert.equal(v24.sha256, hash(JSON.stringify(v24.frozen)));
  return v24;
}

function pinnedV25(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v25.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '4596c89459f46450f18ba9618ee708045126df81dc7ac5a93610892baf2e08e6');
  const v25 = JSON.parse(text);
  assert.equal(v25.sha256, hash(JSON.stringify(v25.frozen)));
  return v25;
}

function pinnedV26(): ReturnType<typeof loadManifest> {
  const text = readFileSync(new URL('./manifest-v26.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'bb3509f19f01c902e54b8283915d156ace9e67ba5848b00000f53856b7d41ff1');
  const v26 = JSON.parse(text);
  assert.equal(v26.sha256, hash(JSON.stringify(v26.frozen)));
  return v26;
}

test('v24 records the typed internal failure refactor with v23 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV24().frozen;
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV23().frozen;
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r/manifest.ts', 'server/src/auth.rs', 'server/src/channels.rs']);
});
