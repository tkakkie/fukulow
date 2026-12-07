import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { snapshotFile, snapshotIdentity } from '../search-engines/d3r/snapshot.ts';
import { stageSHash } from './plan.ts';
import { manifestBinding, physicalInput, publish, verifyRestored, type Manifest } from './physical-fixture.ts';
import { dbImage } from './stack.ts';

test('physical input is pinned by manifest and verified archive hashes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-manifest-'));
  try {
    const archive = join(dir, snapshotFile);
    writeFileSync(archive, 'snapshot example');
    const profile = {messages: 1, terms: 297, grams: {}};
    const manifest: Manifest = {
      version: 1, small: true, dbImage, stageSHash, appImage: 'sha256:' + '0'.repeat(64), revision: 'a'.repeat(40),
      sourceRevision: 'b'.repeat(40), sourceSha256: 'b'.repeat(64), bytes: 16, organization: '00000000-0000-4000-8000-000000000001',
      startingState: 'c'.repeat(32),
      snapshot: {file: snapshotFile, systemIdentifier: '42', ...await snapshotIdentity(archive)},
      geometry: {tuples: 860, pages: 10, heapPages: 10, visible: 9, frozen: 8, catalogVisible: 9, catalogFrozen: 8,
        freezeAge: 50, freezeXid: '300', inserts: 0, options: []},
      search: {index: 'CREATE UNIQUE INDEX message_search_terms_lookup ON public.message_search_terms USING btree ' +
        '(organization_id, channel_id, term, created_at DESC, message_id DESC)', anchors: {}, tail: profile, stageSTail: profile, app: profile},
    };
    publish(dir, manifest);
    const {sha256} = await snapshotIdentity(join(dir, 'fixture-manifest.json'));
    const load = (hash = sha256, small = true) => physicalInput(dir, hash, manifest.appImage, manifest.revision, small);
    assert.deepEqual((await load()).manifest, manifest);
    await assert.rejects(load('c'.repeat(64)), /manifest checksum/);
    await assert.rejects(load(sha256, false), /full artifact/);
    for (const patch of [{dbImage: 'other'}, {appImage: 'other'}, {revision: 'other'}, {stageSHash: 'other'}])
      assert.throws(() => manifestBinding({...manifest, ...patch}, manifest.appImage, manifest.revision, true), /pins differ/);
    const restored = (id = '42', disconnected = 't', freezeAge = 55) => ({
      admin: (query: string) => query.includes('pg_control_system') ? id : disconnected,
      sql: (_db: string, query: string) => query.includes('pg_visibility_map(') ? '0' : JSON.stringify({...manifest.geometry, freezeAge}),
    });
    assert.throws(() => verifyRestored(restored('43'), manifest, () => {}), /cluster identity drift/);
    assert.throws(() => verifyRestored(restored('42', 'f'), manifest, () => {}), /reject connections/);
    assert.throws(() => verifyRestored(restored('42', 't', 5051), manifest, () => {}), /restored freeze age drift/);
    writeFileSync(archive, 'changed snapshot');
    await assert.rejects(load(), /snapshot identity mismatch/i);
    writeFileSync(archive, 'short');
    await assert.rejects(load(), /snapshot identity mismatch/i);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
