import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { docker, sql } from '../bench.ts';
import { literal, org } from '../seed.ts';
import { scopes, type Scope } from './plan.ts';
import type { Target } from './psql.ts';
import { verifyAppRls } from './rls.ts';

export type Counters = {driving: number; probes: number; visits: number; selection: number};
const historicalScopes = {
  base0: {size: 1, where: 'n = 0'},
  priv2: {size: 2, where: 'n IN (5, 15)'},
  mixed30: {size: 30, where: 'in_scope AND (n % 8 = 0)'},
} as const;
export type FixtureScope = Scope | keyof typeof historicalScopes;
export type Control = {id: string; raw: string; scope: FixtureScope};
export type Fixture = Target & {
  owner: string; image: string; channels: Record<FixtureScope, string[]>;
  previous: Record<'T1' | 'L1', Omit<Counters, 'selection'>>;
  a4: Control[];
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const historicalScopeNames = Object.keys(historicalScopes) as (keyof typeof historicalScopes)[];
const fixtureScopes = [...scopes, ...historicalScopeNames];
const safeIdentifier = /^[a-z_][a-z_0-9]{0,62}$/;
const organizationIds = [org(1), org(2)];

export function readFixture(file: string): Fixture {
  const config = JSON.parse(readFileSync(file, 'utf8')) as Fixture;
  assert.match(config.container, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
  for (const identifier of [config.database, config.owner]) assert.match(identifier, safeIdentifier);
  assert.notEqual(config.owner, 'fukulow_app');
  assert.match(config.image, /^\S+@sha256:[a-f0-9]{64}$/);
  assert.match(config.organization, uuid);
  for (const scope of fixtureScopes) {
    const ids = config.channels[scope];
    const size = typeof scope === 'number' ? scope : historicalScopes[scope].size;
    assert.equal(new Set(ids).size, size, `Scope ${scope} has the wrong Channel count`);
    assert.equal(ids.length, size, `Scope ${scope} has duplicate Channels`);
    for (const id of ids) {
      assert.match(id, uuid);
      assert.ok(config.channels[224].includes(id), `Channel outside the 224-Channel scope: ${id}`);
    }
  }
  for (const name of ['T1', 'L1'] as const) {
    for (const field of ['driving', 'probes', 'visits'] as const) {
      const value = config.previous[name][field];
      assert.ok(Number.isSafeInteger(value) && value > 0, `Missing historical V0 counter: ${name} ${field}`);
    }
  }
  assert.equal(config.a4.length, 66, 'The historical A4 set has 66 cases');
  assert.equal(new Set(config.a4.map(c => c.id)).size, 66, 'Duplicate historical A4 ID');
  for (const c of config.a4) {
    assert.ok(c.id && c.raw && fixtureScopes.includes(c.scope), 'Invalid historical A4 case');
  }
  return config;
}

export type OwnerConnection = Pick<Fixture, 'container' | 'database' | 'owner'>;
export const ownerSql = (fixture: Fixture, text: string, database = fixture.database) =>
  sql(fixture.container, database, text, fixture.owner);

export function verifyFixtureScope(fixture: Fixture, query: (text: string) => string) {
  assert.equal(fixture.organization, org(1), 'The measured Organization must be #1320 Org 1');
  const actual = JSON.parse(query(`SELECT json_agg(organization_id ORDER BY organization_id)
    FROM public.organizations;`)) as string[];
  assert.deepEqual(actual, organizationIds, 'Organizations differ from #1320');
  assert.equal(query(`SELECT count(*) FROM public.channels WHERE organization_id = ${literal(fixture.organization)}
    AND id = ANY(${scopeArray(fixture, 224)});`), '224', 'Scoped Channels must belong to #1320 Org 1');
  for (const scope of historicalScopeNames) {
    const ids = JSON.parse(query(`SELECT json_agg(id ORDER BY md5(id::text))
      FROM public.repro_channels WHERE ${historicalScopes[scope].where};`));
    assert.deepEqual(fixture.channels[scope], ids, `Scope ${scope} differs from #1303`);
  }
  return actual.length;
}

export function verifyFixture(fixture: Fixture, inspect = docker, runSql = sql) {
  const owner = (text: string) => runSql(fixture.container, fixture.database, text, fixture.owner);
  const image = inspect('inspect', '--format', '{{.Image}}', fixture.container);
  assert.equal(image, inspect('image', 'inspect', '--format', '{{.Id}}', fixture.image), 'Container image differs from #1320');
  const settings = JSON.parse(owner(`SELECT json_object_agg(name, setting)
    FROM pg_settings WHERE name IN ('server_version_num','jit','shared_buffers','max_wal_size',
        'track_io_timing','track_counts');`)) as Record<string, string>;
  assert.match(settings.server_version_num, /^18[0-9]{4}$/);
  assert.deepEqual([settings.jit, settings.shared_buffers, settings.max_wal_size, settings.track_io_timing,
    settings.track_counts], ['off', '16384', '8192', 'off', 'on'], 'PostgreSQL settings differ from the plan');
  const overrides = JSON.parse(owner(`SELECT coalesce(json_object_agg(name, setting), '{}')
    FROM pg_settings WHERE setting IS DISTINCT FROM boot_val AND name NOT IN ('jit', 'max_wal_size', 'shared_buffers')
      AND source NOT IN ('default', 'dynamic default', 'override')
      AND (category LIKE 'Query Tuning%' OR category LIKE 'Resource Usage%'
        OR category LIKE 'Write-Ahead Log%' OR category = 'Autovacuum');`)) as Record<string, string>;
  assert.deepEqual(overrides, {}, 'Unexpected PostgreSQL tuning override');
  const rls = verifyAppRls(text => runSql(fixture.container, fixture.database, text, 'fukulow_app'));
  const organizations = verifyFixtureScope(fixture, owner);
  const fixtureCounts = JSON.parse(owner(`SELECT json_build_object(
    'termsEstimate', (SELECT reltuples FROM pg_class WHERE oid='public.message_search_terms'::regclass),
    'databaseBytes', pg_database_size(current_database()));`)) as {
      termsEstimate: number; databaseBytes: number;
    };
  return {image, settings, rls, organizations, ...fixtureCounts};
}

export const scopeArray = (fixture: Fixture, scope: FixtureScope) => sqlArray(fixture.channels[scope], 'uuid');
export const sqlArray = (items: readonly string[], type = 'text') => `ARRAY[${items.map(literal).join(',')}]::${type}[]`;

export function noOtherClients(fixture: OwnerConnection) {
  return sql(fixture.container, fixture.database, `SELECT count(*) FROM pg_stat_activity
    WHERE backend_type='client backend' AND pid <> pg_backend_pid();`, fixture.owner) === '0';
}
