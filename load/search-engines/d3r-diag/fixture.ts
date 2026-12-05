import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { docker, sql } from '../bench.ts';
import { verifyRls } from '../d3r/rls.ts';
import { literal } from '../seed.ts';
import { scopes, type Scope } from './plan.ts';
import type { Target } from './psql.ts';

export type Counters = {driving: number; probes: number; visits: number; selection: number};
export type Control = {id: string; raw: string; scope: Scope};
export type Fixture = Target & {
  owner: string; image: string; channels: Record<Scope, string[]>;
  previous: Record<'T1' | 'L1', Omit<Counters, 'selection'>>;
  a4: Control[];
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const scopedSize = (s: number): s is Scope => scopes.some(size => size === s);
const safeIdentifier = /^[a-z_][a-z_0-9]{0,62}$/;

export function readFixture(file: string): Fixture {
  const config = JSON.parse(readFileSync(file, 'utf8')) as Fixture;
  assert.match(config.container, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
  for (const identifier of [config.database, config.owner]) assert.match(identifier, safeIdentifier);
  assert.notEqual(config.owner, 'fukulow_app');
  assert.match(config.image, /^\S+@sha256:[a-f0-9]{64}$/);
  assert.match(config.organization, uuid);
  for (const scope of scopes) {
    const ids = config.channels[scope];
    assert.equal(new Set(ids).size, scope, `Scope ${scope} has the wrong Channel count`);
    assert.equal(ids.length, scope, `Scope ${scope} has duplicate Channels`);
    for (const id of ids) {
      assert.match(id, uuid);
      assert.ok(config.channels[224].includes(id), `Channel outside the 224-Channel scope: ${id}`);
    }
  }
  for (const name of ['T1', 'L1'] as const) {
    for (const field of ['driving', 'probes', 'visits'] as const) {
      const value = config.previous[name][field];
      assert.ok(Number.isSafeInteger(value) && value > 0, `Missing December 2 V0 counter: ${name} ${field}`);
    }
  }
  assert.equal(config.a4.length, 66, 'The historical A4 set has 66 cases');
  assert.equal(new Set(config.a4.map(c => c.id)).size, 66, 'Duplicate historical A4 ID');
  for (const c of config.a4) {
    assert.ok(c.id && c.raw && scopedSize(c.scope), 'Invalid historical A4 case');
  }
  return config;
}

export const ownerSql = (fixture: Fixture, text: string, database = fixture.database) =>
  sql(fixture.container, database, text, fixture.owner);

export function verifyFixture(fixture: Fixture) {
  const image = docker('inspect', '--format', '{{.Image}}', fixture.container);
  assert.equal(image, docker('image', 'inspect', '--format', '{{.Id}}', fixture.image), 'Container image differs from #1320');
  const settings = JSON.parse(ownerSql(fixture, `SELECT json_object_agg(name, setting)
    FROM pg_settings WHERE name IN ('server_version_num','jit','shared_buffers','max_wal_size',
        'track_io_timing','track_counts');`)) as Record<string, string>;
  assert.match(settings.server_version_num, /^18[0-9]{4}$/);
  assert.deepEqual([settings.jit, settings.shared_buffers, settings.max_wal_size, settings.track_io_timing,
    settings.track_counts], ['off', '16384', '8192', 'off', 'on'], 'PostgreSQL settings differ from the plan');
  const overrides = JSON.parse(ownerSql(fixture, `SELECT coalesce(json_object_agg(name, setting), '{}')
    FROM pg_settings WHERE setting IS DISTINCT FROM boot_val AND name NOT IN ('jit', 'max_wal_size', 'shared_buffers')
      AND source NOT IN ('default', 'dynamic default', 'override')
      AND (category LIKE 'Query Tuning%' OR category LIKE 'Resource Usage%'
        OR category LIKE 'Write-Ahead Log%' OR category = 'Autovacuum');`)) as Record<string, string>;
  assert.deepEqual(overrides, {}, 'Unexpected PostgreSQL tuning override');
  const rls = verifyRls(text => sql(fixture.container, fixture.database, text, 'fukulow_app'), {});
  const fixtureCounts = JSON.parse(ownerSql(fixture, `SELECT json_build_object(
    'organizations', (SELECT count(*) FROM public.organizations),
    'termsEstimate', (SELECT reltuples FROM pg_class WHERE oid='public.message_search_terms'::regclass),
    'databaseBytes', pg_database_size(current_database()));`)) as {
      organizations: number; termsEstimate: number; databaseBytes: number;
    };
  assert.equal(fixtureCounts.organizations, 1);
  return {image, settings, rls, ...fixtureCounts};
}

export const scopeArray = (fixture: Fixture, scope: Scope) => sqlArray(fixture.channels[scope], 'uuid');
export const sqlArray = (items: readonly string[], type = 'text') => `ARRAY[${items.map(literal).join(',')}]::${type}[]`;

export function noOtherClients(fixture: Fixture) {
  return ownerSql(fixture, `SELECT count(*) FROM pg_stat_activity
    WHERE backend_type='client backend' AND pid <> pg_backend_pid();`) === '0';
}
