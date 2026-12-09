import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { drivingCandidates, firstPosition, pageSize, type Position } from '../d3r/path.ts';
import { channel, member, org, uuid } from '../seed.ts';
import { execute, prepare } from './arguments.ts';
import { parseRows } from './exactness.ts';
import { readExplain, type Explain } from './explain.ts';
import type { Fixture } from './fixture.ts';
import { candidates, hasAbsence, jointPages, type Arm } from './joint-pages.ts';
import { jointShape } from './joint-shape.ts';
import { transaction } from './psql.ts';

const migrations = new URL('../../../server/migrations/', import.meta.url);
const [publicA, publicB, fallback, privateChannel, dm, missScope] = [1, 2, 3, 4, 5, 6].map(n => channel(1, n));
const foreign = channel(2, 1);
const tied = '2026-01-01T00:00:00.000000Z';
const long = 'abcdefghijkl';
const eight = 'あいうえおかきくけこ';
const decoy = 'abc bcd cde def efg fgh ghi hij ijk jkl';
const sample = (id: number, at = tied): Position => [at, uuid(id)];

test('joint pages preserve V1 keys under FORCE RLS and use the generic gate and limit', () => {
  const target = process.env.SEARCH_ORACLE_POSTGRES;
  assert.ok(target, 'Set SEARCH_ORACLE_POSTGRES to an isolated PostgreSQL 18 test container');
  const container = target;
  const database = 'd3r_joint_' + randomUUID().replaceAll('-', '');
  const appRole = database + '_app';
  const psql = (input: string, db = database) => {
    const result = spawnSync('docker', ['exec', '-i', container, 'psql', '-XqAt', '-F', '\t',
      '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'], {input, encoding: 'utf8', timeout: 30_000});
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.match(psql('SHOW server_version_num;', 'postgres'), /^18\d{4}$/);
  psql(`CREATE DATABASE ${database} TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'en-US';`, 'postgres');
  try {
    const schema = readdirSync(migrations).filter(file => file.endsWith('.sql')).sort().map(file =>
      `BEGIN;\n${readFileSync(new URL(file, migrations), 'utf8')}\nCOMMIT;`);
    psql(schema.join('\n'));
    psql(`CREATE ROLE ${appRole};
    ALTER TABLE messages FORCE ROW LEVEL SECURITY;
    GRANT SELECT ON messages, message_search_terms TO ${appRole};
    INSERT INTO organizations (organization_id, name) VALUES ('${org(1)}', 'One'), ('${org(2)}', 'Two');
    INSERT INTO accounts (id, email, password_hash) VALUES
      ('${uuid(101)}','one@example.test','unused'), ('${uuid(102)}','two@example.test','unused'),
      ('${uuid(103)}','three@example.test','unused');
    INSERT INTO users (organization_id, id, account_id, name, role) VALUES
      ('${org(1)}', '${member(1, 1)}', '${uuid(101)}', 'One', 'owner'),
      ('${org(2)}', '${member(2, 1)}', '${uuid(102)}', 'Two', 'owner'),
      ('${org(1)}', '${member(1, 2)}', '${uuid(103)}', 'Three', 'member');
    INSERT INTO channels (organization_id, id, name, visibility) VALUES
      ('${org(1)}', '${publicA}', 'A', 'public'), ('${org(1)}', '${publicB}', 'B', 'public'),
      ('${org(1)}', '${fallback}', 'Fallback', 'public'), ('${org(1)}', '${privateChannel}', 'Private', 'private'),
      ('${org(1)}', '${missScope}', 'Miss', 'public'),
      ('${org(2)}', '${foreign}', 'Foreign', 'public');
    INSERT INTO channels (organization_id, id, kind, lower_member_id, higher_member_id)
      VALUES ('${org(1)}', '${dm}', 'dm', '${member(1, 1)}', '${member(1, 2)}');`);
    const insert = (id: number, scope: string, body: string, tenant = 1, at = tied) =>
      `('${org(tenant)}','${uuid(id)}','${scope}',${id},'${member(tenant, 1)}',gen_random_uuid(),'${body}','${at}')`;
    const rows = [
      ...Array.from({length: 36}, (_, i) => insert(200 + i, publicA, `${long} ${eight} api 開発 x`)),
      ...Array.from({length: 20}, (_, i) => insert(300 + i, publicB, `${long} ${eight} api 開発`)),
      ...Array.from({length: 42}, (_, i) => insert(500 + i, fallback, i < 21 ? long : decoy)),
      insert(80, publicB, decoy), insert(90, publicB, `${long}m`),
      insert(700, missScope, drivingCandidates([long]).join(" ")), insert(701, missScope, long),
      insert(800, privateChannel, `${long}zzp`), insert(801, dm, `${long}zzd`),
      insert(802, foreign, `${long}zzf`, 2),
    ];
    psql(`INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body,created_at)
      VALUES ${rows.join(',')};
      INSERT INTO message_search_terms (organization_id,channel_id,term,created_at,message_id)
      SELECT organization_id,channel_id,term,created_at,id FROM messages
      CROSS JOIN LATERAL public.fukulow_search_terms(body) t(term);
      ANALYZE;
      VACUUM messages;
      VACUUM message_search_terms;`);
    assert.equal(psql(`SET ROLE ${appRole};
      SELECT current_user || ':' || row_security_active('message_search_terms') ||
        ':' || row_security_active('messages') || ':' ||
        (SELECT bool_and(relforcerowsecurity) FROM pg_class WHERE oid IN ('messages'::regclass,'message_search_terms'::regclass));`),
    `${appRole}:true:true:true`);
    const pages = jointPages();
    function run(arm: Arm, terms: string[], channels: string[], cursor: Position = firstPosition,
      explain = false, tenant = org(1), boundTenant = tenant) {
      const fixture = {organization: boundTenant, channels: {base0: channels}} as Fixture;
      const ranked = drivingCandidates(terms);
      assert.ok(ranked.length > 0);
      const args = execute(fixture, 'base0', terms, ranked, arm, ranked[0], cursor);
      return psql(`SET ROLE ${appRole};
      ${transaction({organization: tenant, container, database}, 'none')}
      ${prepare(pages[arm], arm)}
      ${explain ? 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' : ''}${args};
      COMMIT;`);
    }
    function parity(terms: string[], channels: string[], expected: number[], tenant = org(1), boundTenant = tenant) {
      let cursor: Position = firstPosition;
      for (let i = 0; ; i += pageSize) {
        const reference = parseRows(run('V1', terms, channels, cursor, false, tenant, boundTenant));
        assert.deepEqual(reference, expected.slice(i, i + pageSize + 1).map(id => [uuid(id), tied]), terms.join(' '));
        for (const arm of ['V0', 'Vf', ...candidates] as const) {
          assert.deepEqual(parseRows(run(arm, terms, channels, cursor, false, tenant, boundTenant)), reference,
            `${arm}: ${terms.join(' ')}, page ${i / pageSize + 1}`);
        }
        if (reference.length <= pageSize) break;
        cursor = [tied, reference[pageSize - 1][0]];
      }
    }
    const newest = (max: number, min: number) => Array.from({length: max - min + 1}, (_, i) => max - i);
    const publicHits = [...newest(319, 300), ...newest(235, 200)];
    assert.equal(drivingCandidates([eight]).length, 8);
    parity([eight], [publicA, publicB], publicHits);
    parity([long], [publicB, publicA], [...publicHits, 90]);
    parity(['api'], [publicA, publicB], publicHits);
    parity(['開発'], [publicA, publicB], publicHits);
    parity([long, 'x'], [publicA, publicB], newest(235, 200));
    parity([long, 'z'], [publicA, publicB], []);
    parity([long], [fallback], newest(520, 500));
    parity([long, 'x'], [fallback], []);
    parity([long], [missScope], [701]);
    parity([`${long}m`], [publicA, publicB], [90]);
    parity([`${long}zzp`], [publicA, publicB], []);
    parity([`${long}zzp`], [privateChannel], [800]);
    parity([`${long}zzd`], [publicA, publicB], []);
    parity([`${long}zzd`], [dm], [801]);
    parity([`${long}zzf`], [publicA, foreign], []);
    parity([`${long}zzf`], [foreign], [], org(1), org(2));
    parity([`${long}zzf`], [foreign], [802], org(2));

    const explain = (arm: Arm, words: string[], scopes: string[], cursor?: Position): Explain =>
      readExplain(run(arm, words, scopes, cursor, true));
    for (const arm of ['V0', 'V1', 'Vf', ...candidates] as const) {
      // The extra grams exist in this Channel above this tied cursor only.
      const absent = explain(arm, [long], [missScope], sample(701));
      const exactEight = explain(arm, [eight], [publicA, publicB]);
      const hit = explain(arm, [long], [publicA, publicB]);
      const missFacts = jointShape(absent, arm, hasAbsence(arm), 2, 1);
      const eightFacts = jointShape(exactEight, arm, false, 0, 2);
      const hitFacts = jointShape(hit, arm, false, 2, 2);
      const singleFacts = jointShape(explain(arm, ['api'], [publicA]), arm, false, 0, 1, candidates.some(candidate => candidate === arm));
      for (const fact of [missFacts, eightFacts, hitFacts, singleFacts]) assert.deepEqual(fact.errors, [], arm);
      if (hasAbsence(arm)) {
        assert.deepEqual(missFacts.counters, {driving: 0, selection: 0, probes: 0, visits: 0, absenceSeeks: 1});
        assert.equal(eightFacts.counters.absenceSeeks, 0);
        assert.equal(hitFacts.counters.absenceSeeks, 2);
      }
      if (candidates.some(candidate => candidate === arm)) assert.equal(singleFacts.counters.selection, 0);
      if (arm === 'Full') {
        assert.equal(hitFacts.orderedRows, 21);
        assert.equal(hitFacts.counters.visits, 21);
        assert.ok(hitFacts.orderedProbes > 0);
        assert.equal(eightFacts.orderedRows, 0);
      }
    }
  } finally {
    psql(`DROP DATABASE ${database};`, 'postgres');
    psql(`DROP ROLE IF EXISTS ${appRole};`, 'postgres');
  }
});
