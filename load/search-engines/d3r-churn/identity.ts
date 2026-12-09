import assert from 'node:assert/strict';
import { hash } from '../manifest.ts';
import { owner, verifyImage, type Images, type Names } from './cluster.ts';
import { full, sourceCommit } from './design.ts';
import { git, loadManifest } from './manifest.ts';
import { settingsEvidence, verifySettings, type PgSettings } from './postgres-settings.ts';

const settingsSql = `SELECT jsonb_object_agg(name, jsonb_build_object('value', setting, 'source', source, 'unit', unit))
  FROM pg_settings;`;
const relOptions = `SELECT jsonb_object_agg(relname, reloptions) FROM pg_class WHERE oid IN (
  'public.messages'::regclass, 'public.message_search_terms'::regclass,
  'public.message_search_terms_lookup'::regclass);`;

export function identity(resources: Names, images: Images) {
  const manifest = loadManifest();
  verifyImage(resources.server, images.pg);
  verifyImage(resources.client, images.pg);
  const settings: PgSettings = JSON.parse(owner(resources, settingsSql));
  verifySettings(settings);
  const tables = JSON.parse(owner(resources, relOptions));
  assert.ok(Object.values(tables).length === 3 && Object.values(tables).every(value => value === null),
    'Unexpected relation storage override');
  assert.equal(owner(resources, "SELECT to_regclass('public.message_search_terms_maintenance') IS NULL;"), 't',
    'Removed search maintenance index is present');
  return {commit: git('rev-parse', 'HEAD'), productCommit: sourceCommit, manifest: manifest.fileHash,
    images, settingsHash: hash(JSON.stringify({settings, tables})), settings: settingsEvidence(settings), tables, seed: full.seed};
}
export type Identity = ReturnType<typeof identity>;
