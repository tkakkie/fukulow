import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deleteTermsSource, editTermsSource } from '../d3r/manifest.ts';
import { productionPath, sources } from '../d3r/path.ts';
import { hash } from '../manifest.ts';
import { loadManifest, schemaCommit, verifyPinnedSchema } from './manifest.ts';

test('the leak manifest freezes this harness separately from the pinned migration and d3r source commit', () => {
  const {frozen} = loadManifest();
  assert.equal(frozen.schemaCommit, schemaCommit);
  assert.match(frozen.postgres.image, /^postgres:18\.6@sha256:[0-9a-f]{64}$/);
  assert.equal(frozen.postgres.settings.autovacuum, 'off');
  assert.deepEqual(verifyPinnedSchema(), productionPath());
  assert.deepEqual(frozen.freeze.formal, {blocksPerArm: 10, clients: 5, measuredPerClient: 20, messages: 24_000, many: 1_000});
  assert.equal(frozen.freeze.bootstrap.resamples, 10_000);
  const {version, sourceHashes, ...conditions} = pinnedV27();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV26();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.channelVisibility].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      sources.channels, sources.channelVisibility]);

  const {version: v28Version, sourceHashes: v28Sources, ...v28Conditions} = pinnedV28();
  assert.equal(v28Version, version + 1);
  assert.deepEqual(v28Conditions, conditions);
  assert.deepEqual(v28Sources.map(source => source.path), sourceHashes.map(source => source.path));
  const v27Hashes = new Map(sourceHashes.map(source => [source.path, source.sha256]));
  assert.deepEqual(v28Sources.filter(source => v27Hashes.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.channels, sources.channelVisibility]);

  const {version: v29Version, sourceHashes: v29Sources, ...v29Conditions} = pinnedV29();
  assert.equal(v29Version, v28Version + 1);
  assert.deepEqual(v29Conditions, v28Conditions);
  assert.deepEqual(v29Sources.map(source => source.path), v28Sources.map(source => source.path));
  const v28Hashes = new Map(v28Sources.map(source => [source.path, source.sha256]));
  assert.deepEqual(v29Sources.filter(source => v28Hashes.get(source.path) !== source.sha256).map(source => source.path),
    ['load/launcher/launcher.ts', 'load/search-engines/d3r-leak/manifest.ts']);

  const {version: v30Version, sourceHashes: v30Sources, ...v30Conditions} = pinnedV30();
  assert.equal(v30Version, v29Version + 1);
  assert.deepEqual(v30Conditions, v29Conditions);
  assert.deepEqual(v30Sources.map(source => source.path), v29Sources.map(source => source.path));
  const v29Hashes = new Map(v29Sources.map(source => [source.path, source.sha256]));
  assert.deepEqual(v30Sources.filter(source => v29Hashes.get(source.path) !== source.sha256).map(source => source.path),
    ['load/launcher/launcher.ts', 'load/search-engines/d3r-leak/manifest.ts']);
});

function pinnedV31(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v31.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'a81b5c537818f1aa7d2a92ca3cc89a9e5b5d38a19bac8b47994ada44d81e3917');
  const v31 = JSON.parse(text);
  assert.equal(v31.sha256, hash(JSON.stringify(v31.frozen)));
  return v31.frozen;
}

function pinnedV32(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v32.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'e4231e77201ee8508881862912edeef086fc95c88f88021bdcb7d677e6e2c6c5');
  const v32 = JSON.parse(text);
  assert.equal(v32.sha256, hash(JSON.stringify(v32.frozen)));
  return v32.frozen;
}

function pinnedV33(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v33.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'c76bb8cfea701a161ffbe65994a14f9d01fbd23f4d552c214bc62d9a1055b4b4');
  const v33 = JSON.parse(text);
  assert.equal(v33.sha256, hash(JSON.stringify(v33.frozen)));
  return v33.frozen;
}

function pinnedV34(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v34.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '8b29600c1b4fe37be2936e080bfe4c670fe5e587f2a2c115c537454ac84043f1');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV35(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v35.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '6a87417461e1887a52867b0598501ea96c3fc134a10a00eefcd30486b5c6df81');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV36(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v36.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'e2c8da7f1a1d771ef299f38a11df9aa9aa82488d18b44b373774ddfa9d63ed64');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV37(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v37.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '887f1f8b93598ed801f1e2abffb7aebd057963a46c9613e96cbbbb3a202b855e');
  const doc = JSON.parse(text);
  assert.equal(doc.frozen.version, 37);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV38(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v38.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'e353237d644d08517d7bb6ba64184c79bacdfc06e763ac60fafdbeac6c04b618');
  const doc = JSON.parse(text);
  assert.equal(doc.frozen.version, 38);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV39(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v39.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'd4b9fed4ed435ed33d3291209792d9db02e03a1719a061118dfc1e5e4eb9ee0c');
  const doc = JSON.parse(text);
  assert.equal(doc.frozen.version, 39);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV40(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v40.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '9a9d2e8fb52ccbd87aa729c0c43d46462e64341803fe1beda44cfa79f7ffeafd');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV41(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v41.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '0e06546f60dcca4cb51724ef1434394791f867d2e926d39a73e5ab56930304db');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV42(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v42.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '87daad6283986fa029337a3e44f73b208cb649ff7d3d8884d002b22d65b7c94c');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV43(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v43.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '7385bf55249aba77af6f3cb273f495eca71c738cb40a98b057818691ad4f104a');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV44(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v44.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '43cbd36a95e55f712d3fda9d18d8c4650b122652749d6511934f8940534e0ea9');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV45(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v45.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '25cd98235cd2ffd61eb4fcabd59e199abf8e807207c8e1bd29d41b9188c7ca63');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV46(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v46.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'c8b32fdc37afecb0d3ae479f237439ab01400a63b2a879ec812f54d048d75389');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV47(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v47.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'f0b9679d3dee0db63eed500d2eedfcc4c24cb19414b955795f8f7bcb1aab1434');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV48(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v48.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '9897b91f40ed590c3a629e1b533dc743a3f6a7d3ffb1273a81741bdf40fb4882');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV49(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v49.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'eb1b4d4a60c642ec8c45df4fcd7e89749bada7a7ef9ee1974ba1139a5ed81883');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV50(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v50.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'e0e4b8b4a85a459b7d91c567d3128a15f89e05129337fe93b44fc5ffef7aaf9e');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV51(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v51.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'e1a02fef200cba1639bd5e86b7e8202b7ac9cc35c081b2c6c605161a9412e7f7');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV52(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v52.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'b4257da8e64ff2f9e84f0f670fdf66347558a0a84b1efe8648c9205ea7426f0a');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV53(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v53.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'ce193ea94788e63eb60fd8cae81e425b68a9985b7661b7bf96e003fa3fc0fd51');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV54(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v54.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '5efe3f96e2d3a770807abce46ec711e0d795249ae9f847f0f88c7f807804c87b');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV55(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v55.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'ee93fe57080b8fd70fbe48ca4af013e61751b24bf3316e030b4d35df2b4f7c66');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV56(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v56.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '24bd12db6a59ccee1aad57e98cb4860ae767182d206c9a3544723267b336f94e');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV57(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v57.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'ed7df52aa1abdf447b40d1cd5b9df531c11c67cf0a37117e6db03798cd0fe20d');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV58(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v58.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'fcb6d4fc988a38001c55ded24761fb77087e37456b6b72e5f3fbe6a8af8ace41');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV59(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v59.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '56d83432ca0d1c4fc866b90820d23fe045d78bfaca456c32d64902adcdaa26ff');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV60(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v60.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '669fd97e9a74b87af5a493b32b8829e8048ab290171f159e5f7e15d76bce2138');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV61(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v61.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '5f917dca70c454089469179fc39992a28068a7c2776a7fd9b649457af9cf6f01');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

function pinnedV62(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v62.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '22112100f6dd0f3138f7008dd24c91a0263295ad962bb3a69de5973b7d7a3e4a');
  const doc = JSON.parse(text);
  assert.equal(doc.sha256, hash(JSON.stringify(doc.frozen)));
  return doc.frozen;
}

test('leak v63 pins Channel descriptions with v62 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = loadManifest().frozen;
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV62();
  const migration = 'server/migrations/202612110005_channel_description.sql';
  assert.deepEqual([previousVersion, version], [62, 63]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', migration, sources.channels]);
});

test('leak v62 pins Attachment download with v61 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV62();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV61();
  const migration = 'server/migrations/202612110004_attachment_download.sql';
  assert.deepEqual([previousVersion, version], [61, 62]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', migration, 'server/src/auth.rs', 'server/src/channels.rs',
      'server/src/channels/visibility.rs']);
});

test('leak v61 pins Attachment upload with v60 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV61();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV60();
  const migration = 'server/migrations/202612110003_attachment_upload.sql';
  assert.deepEqual([previousVersion, version], [60, 61]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), migration].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', migration]);
});

test('leak v60 pins both migrations with v59 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV60();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV59();
  const migrations = ['server/migrations/202612110001_saved_messages.sql',
    'server/migrations/202612110002_attachment_storage.sql'];
  assert.deepEqual([previousVersion, version], [59, 60]);
  assert.deepEqual(conditions, previousConditions);
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.map(source => source.path), [...before.keys(), ...migrations].sort());
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r-leak/manifest.ts',
      'load/search-engines/d3r/manifest.ts', 'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts',
      ...migrations]);
});

test('leak v59 pins Saved Messages sources with v58 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV59();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV58();
  assert.deepEqual([previousVersion, version], [58, 59]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', sources.channels, sources.channelVisibility]);
});

test('leak v58 pins read-position grant sources with v57 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV58();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV57();
  assert.deepEqual([previousVersion, version], [57, 58]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts']);
});

test('leak v57 pins the d3r v52 manifest source with v56 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV57();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV56();
  assert.deepEqual([previousVersion, version], [56, 57]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts']);
});

test('leak v56 pins the reviewed d3r manifest source with v55 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV56();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV55();
  assert.deepEqual([previousVersion, version], [55, 56]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts']);
});

test('leak v55 pins the Unread snapshot grants with v54 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV55();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV54();
  assert.deepEqual([previousVersion, version], [54, 55]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts']);
});

test('leak v54 pins the AppState auth wiring with v53 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV54();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV53();
  assert.deepEqual([previousVersion, version], [53, 54]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.auth].sort());
});

test('leak v53 pins the typed API errors with v52 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV53();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV52();
  assert.deepEqual([previousVersion, version], [52, 53]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.auth, sources.authError, sources.search].sort());
});

test('leak v52 pins the Edit Search writer with v51 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV52();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV51();
  assert.deepEqual([previousVersion, version], [51, 52]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.channels, sources.engine, sources.search].sort());
});

test('leak v51 pins the Delete Search writer with v50 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV51();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV50();
  assert.deepEqual([previousVersion, version], [50, 51]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), deleteTermsSource].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.channels, sources.search, deleteTermsSource].sort());
});

test('leak v50 records the Member and Organization query move with v49 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV50();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV49();
  assert.deepEqual([previousVersion, version], [49, 50]);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.memberQueries, sources.organizations].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      sources.auth, sources.memberQueries, sources.organizations, sources.channelVisibility]);
});

test('leak v49 records the Session extractor split with v48 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV49();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV48();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.organizationAuth].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      sources.auth, sources.organizationAuth]);
});

test('leak v48 pins the live Message Edit and Delete migration with the same schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV48();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV47();
  assert.deepEqual([previousVersion, version], [47, 48]);
  assert.deepEqual(conditions, previousConditions);
  const migration = 'server/migrations/202612080001_message_edit_delete.sql';
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), migration].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', migration, sources.search]);
});

test('leak v47 records the auth handler split with v46 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV47();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV46();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.authIdentity].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      sources.auth, sources.authError, sources.authIdentity]);
});

test('leak v46 records the auth split with v45 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV46();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV45();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), sources.authCredential, sources.authError].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      sources.auth, sources.authCredential, sources.authError]);
});

test('leak v45 records the live index drop and Edit statement with v44 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV45();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV44();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  const migration = 'server/migrations/202612070001_drop_search_maintenance_index.sql';
  assert.deepEqual(sourceHashes.map(source => source.path),
    [...previousSources.map(source => source.path), migration, editTermsSource].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/cluster.ts', 'load/search-engines/d3r-leak/fixture.ts', 'load/search-engines/d3r-leak/manifest.ts',
      'load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/session.ts',
      migration, sources.search, sources.engine, editTermsSource]);
});

test('leak v44 records the Reactor page migration with v43 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV44();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV43();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  const added = 'server/migrations/202612050002_reactor_pages.sql';
  assert.deepEqual(sourceHashes.map(source => source.path), [...previousSources.map(source => source.path), added].sort());
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', added]);
});

test('leak v43 records the Reaction write sources with v42 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV43();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV42();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'server/src/auth.rs',
      'server/src/channels.rs', 'server/src/channels/visibility.rs']);
});

test('leak v42 replans P on every Q4 driving term with v41 conditions and the smoke-chosen K = 512', () => {
  const {version, sourceHashes, positiveK, freeze, ...conditions} = pinnedV42();
  const {version: previousVersion, sourceHashes: previousSources, positiveK: previousK, freeze: previousFreeze,
    ...previousConditions} = pinnedV41();
  assert.equal(version, previousVersion + 1);
  assert.equal(previousK, 128);
  assert.equal(positiveK, 512);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(freeze, {...previousFreeze, smoke: {...previousFreeze.smoke, messages: 2_560},
    smokeCandidates: [...previousFreeze.smokeCandidates, 1_024, 2_048]});
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/arms.ts', 'load/search-engines/d3r-leak/design.ts', 'load/search-engines/d3r-leak/manifest.ts',
      'load/search-engines/d3r-leak/pair.ts', 'load/search-engines/d3r-leak/plan.ts']);
});

test('leak v41 records the Reaction grants with v40 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV41();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV40();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts']);
});

test('leak v40 records the Startup and initial Timeline split with v39 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV40();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV39();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.channels]);
});

test('leak v39 records consolidated send preflight and pre-charge 503 with v38 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV39();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV38();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      sources.auth, sources.channels, sources.channelVisibility]);
});

test('leak v38 records the send Auth pool split with v37 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV38();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV37();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.auth]);
});

test('leak v37 records scoped driving-term selection with v36 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV37();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV36();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r-leak/page.ts',
      'load/search-engines/d3r/engine.ts', 'load/search-engines/d3r/manifest.ts', 'load/search-engines/d3r/path.ts',
      sources.engine, sources.page]);
});

test('leak v36 records the Edit term diff with v35 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV36();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV35();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.search, sources.engine]);
});

test('leak v35 records the bounded Search merge with v34 conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV35();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV34();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.page]);
});

test('leak v34 records measured sign-in scope with v33 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV34();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV33();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.auth]);
});

test('leak v33 records the Rust send term writer with v32 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV33();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV32();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', sources.search, sources.engine]);
});

test('leak v32 records receipt discovery sources with v31 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV32();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV31();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['.gitattributes', 'deploy/db-grants.sql', 'load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts',
      'load/search-engines/manifest.ts', 'load/search-engines/summarize.ts', sources.context]);
});

test('leak v31 records pre-lock send term extraction and reference backfill with v30 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV31();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV30();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/manifest.ts',
      sources.search, sources.engine]);
});

function pinnedV21(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v21.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '8bffd030943db4f5cdcd3032b3e1df363452255c6e27b75458540217e60674a1');
  const v21 = JSON.parse(text);
  assert.equal(v21.sha256, hash(JSON.stringify(v21.frozen)));
  return v21.frozen;
}

test('leak v21 keeps the v20 schema and conditions while the live d3r manifest advances', () => {
  const text = readFileSync(new URL('../manifest-d3r-leak-v20.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'aea77d19f6783c15ba9c3d11b4e789745e8bf5a8dd3a04502fcd3a3de1432ce5');
  const v20 = JSON.parse(text);
  assert.equal(v20.sha256, hash(JSON.stringify(v20.frozen)));
  const {version, sourceHashes, ...conditions} = pinnedV21();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} =
    v20.frozen as ReturnType<typeof loadManifest>['frozen'];
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts']);
});

function pinnedV22(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v22.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '3570ae8df61fcb212ae6a7afb01d2256ede76cba490040c53701b0c82b8723c6');
  const v22 = JSON.parse(text);
  assert.equal(v22.sha256, hash(JSON.stringify(v22.frozen)));
  return v22.frozen;
}

test('leak v22 records the database context refactor with v21 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV22();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV21();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'server/src/database/context.rs']);
});

function pinnedV23(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v23.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '13bb09c8324be32a473fcb74dd6674b3aa5700b0eb5df29bb66973a9293bdf49');
  const v23 = JSON.parse(text);
  assert.equal(v23.sha256, hash(JSON.stringify(v23.frozen)));
  return v23.frozen;
}

test('leak v23 records typed API errors with v22 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV23();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV22();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'server/src/auth.rs', 'server/src/channels.rs']);
});

function pinnedV24(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v24.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '38867298bbbe99dafee1687c3fd638df576abfc1971e5142170f4c4295dd4d71');
  const v24 = JSON.parse(text);
  assert.equal(v24.sha256, hash(JSON.stringify(v24.frozen)));
  return v24.frozen;
}

test('leak v24 records the ServeOptions refactor with v23 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV24();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV23();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'server/src/auth.rs']);
});

function pinnedV25(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v25.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'a2188dbe71099f1b4cd3c40611e3bf71b1a0474a4e0df1367bbbafc019060987');
  const v25 = JSON.parse(text);
  assert.equal(v25.sha256, hash(JSON.stringify(v25.frozen)));
  return v25.frozen;
}

test('leak v25 records the transaction connection guard refactor with v24 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV25();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV24();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'server/src/database/context.rs']);
});

function pinnedV26(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v26.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'ada3c1173826cf5bf98b7d8bc56b901667b112ae43ba7903679159c71974021f');
  const v26 = JSON.parse(text);
  assert.equal(v26.sha256, hash(JSON.stringify(v26.frozen)));
  return v26.frozen;
}

function pinnedV27(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v27.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '5f25f9c38b2d40ffe38a6b3b6029b01ee510cc8bcbc16197dad28867eb3a8fd5');
  const v27 = JSON.parse(text);
  assert.equal(v27.sha256, hash(JSON.stringify(v27.frozen)));
  return v27.frozen;
}

function pinnedV28(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v28.json', import.meta.url), 'utf8');
  assert.equal(hash(text), '36e6b4b73623a6b0f81dc1e9db311051e4d14cf3a267e24379829d9609ea3db9');
  const v28 = JSON.parse(text);
  assert.equal(v28.sha256, hash(JSON.stringify(v28.frozen)));
  return v28.frozen;
}

function pinnedV29(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v29.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'eb816edfa080fe4dd5f94c0f2d796bdc58b1051729fe2e87aa5e1448854baf76');
  const v29 = JSON.parse(text);
  assert.equal(v29.sha256, hash(JSON.stringify(v29.frozen)));
  return v29.frozen;
}

function pinnedV30(): ReturnType<typeof loadManifest>['frozen'] {
  const text = readFileSync(new URL('../manifest-d3r-leak-v30.json', import.meta.url), 'utf8');
  assert.equal(hash(text), 'fad2f0b834c7367de3b3adf74f85ac18a4d504e9620f12756ab9d933c127ffa4');
  const v30 = JSON.parse(text);
  assert.equal(v30.sha256, hash(JSON.stringify(v30.frozen)));
  return v30.frozen;
}

test('leak v26 records the typed internal failure refactor with v25 schema and conditions', () => {
  const {version, sourceHashes, ...conditions} = pinnedV26();
  const {version: previousVersion, sourceHashes: previousSources, ...previousConditions} = pinnedV25();
  assert.equal(version, previousVersion + 1);
  assert.deepEqual(conditions, previousConditions);
  assert.deepEqual(sourceHashes.map(source => source.path), previousSources.map(source => source.path));
  const before = new Map(previousSources.map(source => [source.path, source.sha256]));
  assert.deepEqual(sourceHashes.filter(source => before.get(source.path) !== source.sha256).map(source => source.path),
    ['load/search-engines/d3r-leak/manifest.ts', 'load/search-engines/d3r/manifest.ts', 'server/src/auth.rs',
      'server/src/channels.rs']);
});
