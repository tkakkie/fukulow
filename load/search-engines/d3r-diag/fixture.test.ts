import assert from 'node:assert/strict';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { searchTables } from '../d3r/rls.ts';
import { appSessionSettings } from '../manifest.ts';
import { org, uuid } from '../seed.ts';
import { execute } from './arguments.ts';
import { censusFixtureFacts, censusSql } from './census-sql.ts';
import { readFixture, verifyFixture, verifyFixtureScope, type Fixture, type FixtureScope } from './fixture.ts';

const ids = Array.from({length: 224}, (_, n) => uuid(100 + n));
const a4Scopes: FixtureScope[] = [224, 1, 'base0', 'priv2', 20, 'mixed30'];
const fixture: Fixture = {
  container: 'test', database: 'test', owner: 'owner', organization: org(1), image: 'image@sha256:' + 'a'.repeat(64),
  channels: {1: ids.slice(0, 1), 20: ids.slice(0, 20), 224: ids,
    base0: ids.slice(20, 21), priv2: ids.slice(21, 23), mixed30: ids.slice(23, 53)},
  previous: {T1: {driving: 1, probes: 1, visits: 1}, L1: {driving: 1, probes: 1, visits: 1}},
  a4: Array.from({length: 11}, (_, n) => a4Scopes.map(scope => ({id: `${n}-${scope}`, raw: '開発 API', scope}))).flat(),
};

function assertFixtureRejected(config: unknown, error: RegExp) {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'd3r-diag-'));
  const file = join(dir.path, 'fixture.json');
  writeFileSync(file, JSON.stringify(config));
  assert.throws(() => readFixture(file), error);
}

test('readFixture rejects a #1303 scope with the wrong Channel count', () => {
  assertFixtureRejected({...fixture, channels: {...fixture.channels, priv2: ids.slice(21, 22)}},
    /Scope priv2 has the wrong Channel count/);
});

test('readFixture rejects a #1303 Channel outside channels[224]', () => {
  const outside = uuid(1000);
  assertFixtureRejected({...fixture, channels: {...fixture.channels, base0: [outside]}},
    new RegExp(`Channel outside the 224-Channel scope: ${outside}`));
});

test('readFixture rejects an unrecognized A4 scope', () => {
  const [first, ...rest] = fixture.a4;
  assertFixtureRejected({...fixture, a4: [{...first, scope: 'unknown'}, ...rest]}, /Invalid historical A4 case/);
});

test('the #1320 Organization check accepts both historical IDs and requires the scope in Org 1', () => {
  function database(organizations: string[], channelCount = 224) {
    return (sql: string) => {
      if (sql.includes('public.organizations')) return JSON.stringify(organizations);
      if (sql.includes('public.channels')) {
        assert.ok(sql.includes(`organization_id = '${org(1)}'`));
        assert.ok(sql.includes(ids[223]));
        return String(channelCount);
      }
      assert.match(sql, /FROM public.repro_channels/);
      if (sql.includes('n = 0')) return JSON.stringify(fixture.channels.base0);
      if (sql.includes('n IN (5, 15)')) return JSON.stringify(fixture.channels.priv2);
      assert.match(sql, /in_scope AND \(n % 8 = 0\)/);
      return JSON.stringify(fixture.channels.mixed30);
    };
  }
  const historicalOrganizations = [org(1), org(2)];
  assert.equal(verifyFixtureScope(fixture, database(historicalOrganizations)), 2);
  for (const wrong of [[org(1)], [org(1), org(3)], [...historicalOrganizations, org(3)]]) {
    assert.throws(() => verifyFixtureScope(fixture, database(wrong)), /Organizations differ/);
  }
  assert.throws(() => verifyFixtureScope({...fixture, organization: org(2)}, database(historicalOrganizations)),
    /measured Organization must be #1320 Org 1/);
  assert.throws(() => verifyFixtureScope(fixture, database(historicalOrganizations, 223)), /Scoped Channels/);
  assert.throws(() => verifyFixtureScope({...fixture, channels: {...fixture.channels, base0: [ids[0]]}},
    database(historicalOrganizations)), /Scope base0 differs from #1303/);
});

test('fixture verification requires jit=off as the sole app planner override and checks session, role and RLS', () => {
  const appRole = 'fukulow_app|f|f\n0\n0';
  const tables = Object.fromEntries(searchTables.map(table => [table, [true, true, true]]));
  function verify({session = appSessionSettings, role = appRole, rls = tables,
    planner = {jit: 'off'} as Record<string, string>} = {}) {
    return verifyFixture(fixture, () => 'image-id', (container, database, sql, login) => {
      assert.equal(container, fixture.container);
      assert.equal(database, fixture.database);
      if (login === 'fukulow_app') {
        if (sql.includes('Query Tuning%')) {
          assert.match(sql, /setting IS DISTINCT FROM boot_val/);
          const excluded = sql.match(/name NOT IN \(([^)]+)\)/)?.[1].match(/'[^']+'/g);
          assert.deepEqual(excluded?.map(name => name.slice(1, -1)), Object.keys(appSessionSettings));
          return JSON.stringify(Object.fromEntries(Object.entries(planner)
            .filter(([name, setting]) => name !== 'jit' || setting !== 'on')));
        }
        if (sql.includes('json_object_agg(name, setting)')) {
          const names = [...sql.matchAll(/'([^']+)'/g)].map(match => match[1]);
          return JSON.stringify(names.length ? Object.fromEntries(Object.entries(session)
            .filter(([name]) => names.includes(name))) : null);
        }
        if (sql.includes('FROM pg_roles')) return role;
        assert.match(sql, /row_security_active/);
        return JSON.stringify(rls);
      }
      assert.equal(login, fixture.owner);
      if (sql.includes('server_version_num')) return JSON.stringify({server_version_num: '180007',
        jit: 'off', shared_buffers: '16384', max_wal_size: '8192', track_io_timing: 'off', track_counts: 'on'});
      if (sql.includes('boot_val')) return '{}';
      if (sql.includes('public.organizations')) return JSON.stringify([org(1), org(2)]);
      if (sql.includes('public.channels')) return '224';
      if (sql.includes('n = 0')) return JSON.stringify(fixture.channels.base0);
      if (sql.includes('n IN (5, 15)')) return JSON.stringify(fixture.channels.priv2);
      if (sql.includes('n % 8 = 0')) return JSON.stringify(fixture.channels.mixed30);
      assert.match(sql, /pg_database_size/);
      return '{"termsEstimate":1,"databaseBytes":1}';
    });
  }
  assert.deepEqual(verify().rls, {
    session: {settings: appSessionSettings, plannerOverrides: {jit: 'off'}}, role: appRole, tables,
  });
  const rejected: Record<string, string>[] = [{}, {jit: 'on'}, {jit: 'unexpected'},
    {jit: 'off', enable_seqscan: 'off'}];
  for (const planner of rejected) {
    assert.throws(() => verify({planner}), /Expected jit=off as the only app planner override/);
  }
  assert.throws(() => verify({session: {...appSessionSettings, statement_timeout: '0'}}), /Frozen session settings mismatch/);
  for (const role of ['postgres|f|f\n0\n0', 'fukulow_app|t|f\n0\n0', 'fukulow_app|f|t\n0\n0',
    'fukulow_app|f|f\n1\n0', 'fukulow_app|f|f\n0\n1']) {
    assert.throws(() => verify({role}), /app role settings differ/);
  }
  assert.throws(() => verify({rls: {...tables, messages: [true, true, false]}}), /app table RLS settings differ/);
});

test('fixture dimensions count all Messages and only the 224 scoped Channels', () => {
  const scope = `ARRAY[${ids.map(id => `'${id}'`).join(',')}]::uuid[]`;
  const query = (messages: number, channels: number) => (target: Fixture, sql: string) => {
    assert.equal(target, fixture);
    assert.equal(sql.replace(/\s+/g, ' ').trim(), 'SELECT json_build_object( ' +
      `'messages', (SELECT count(*) FROM public.messages), ` +
      `'channels', (SELECT count(*) FROM public.channels WHERE organization_id = '${org(1)}' AND id = ANY(${scope})));`);
    return JSON.stringify({messages, channels});
  };
  assert.deepEqual(censusFixtureFacts(fixture, query(580091, 224)), {messages: 580091, channels: 224});
  assert.throws(() => censusFixtureFacts(fixture, query(452242, 224)), /Unexpected W1 fixture dimensions/);
  assert.throws(() => censusFixtureFacts(fixture, query(580091, 223)), /Unexpected W1 fixture dimensions/);
});

test('all 66 A4 controls parse and the three restored scopes reach the reference and page queries', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'd3r-diag-'));
  const file = join(dir.path, 'fixture.json');
  writeFileSync(file, JSON.stringify(fixture));
  const parsed = readFixture(file);
  assert.deepEqual(parsed.a4, fixture.a4);
  for (const scope of ['base0', 'priv2', 'mixed30'] as const) {
    const array = `ARRAY[${fixture.channels[scope].map(id => `'${id}'`).join(',')}]::uuid[]`;
    const db = censusSql(async sql => {
      assert.ok(sql.includes(`channel_id = ANY(${array})`));
      return '{"count":0,"rows":[]}';
    }, parsed);
    await db.matches(['api'], scope, true);
    assert.ok(execute(parsed, scope, ['api'], ['api'], 'V1').includes(array));
  }
});
