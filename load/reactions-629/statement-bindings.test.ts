import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { command } from '../slice5/stack.ts';
import { observation } from './fixtures/statement-observation.ts';
import { bindStatements } from './statement-bindings.ts';
import { readStatementObservation, readStatementSnapshot } from './statement-observer.ts';
import { matchesStatement } from './statement-sources.ts';

const watermark = observation('A').entries[4].query!;
const expireProbe = observation('A').entries[10].query!;
const roleProbe = "SELECT $1::text IN ('owner','admin','member'), $1::text, true, NULL::uuid";

test('binds each preregistered statement for both arms with the unrounded PostgreSQL key', () => {
  for (const arm of ['A', 'B'] as const) {
    const { surfaces } = bindStatements(arm, observation(arm));
    assert.equal(surfaces['rest-50'].matches.length, arm === 'A' ? 8 : 7);
    assert.equal(surfaces.websocket.bindings['messages::log::authorized_page_sql (scoped, generic plan)'].queryid, '-9223372036854775807');
    assert.equal(surfaces['shared-refill'].bindings['messages::log::replay_page_sql (scoped)'].userid, 13);
  }
});

test('accepts PostgreSQL representative text with renumbered binds and normalized literals', () => {
  for (const arm of ['A', 'B'] as const) {
    const model = observation(arm);
    const entries = model.entries.map(entry => {
      let ordinal = 100;
      const query = entry.query
        ?.replace(/\$\d+/g, bind => '$' + (Number(bind.slice(1)) + 10))
        .replace(/'(?:[^']|'')*'|\b(?:true|false|1000)\b|(?<=OFFSET )0/g, () => '$' + ++ordinal) ?? null;
      return { ...entry, query };
    });
    assert.doesNotThrow(() => bindStatements(arm, { ...model, entries }));
  }
});

test('matches PostgreSQL 18 collapsed IN lists without overlooking other SQL changes', () => {
  const observed = 'SELECT $1::text IN ($2 /*, ... */), $3::text, $4, $5::uuid';
  assert.ok(matchesStatement(roleProbe, observed));
  assert.equal(matchesStatement(roleProbe, observed + ' WHERE $6'), false);
});

test('rejects page SQL drift on either arm, even when the old fragments still match', () => {
  for (const arm of ['A', 'B'] as const) {
    const model = observation(arm);
    const [page, ...others] = model.entries;
    for (const query of [
      page.query!.replace('AND access.visible', 'AND access.visible AND false'),
      page.query!.replace('LEFT JOIN LATERAL', 'INNER JOIN LATERAL'),
      page.query!.replace('channel_id=$4 AND event_seq', 'channel_id=$2 AND event_seq'),
      page.query!.replace("l.kind='create'", "l.kind='delete'"),
      observation(arm === 'A' ? 'B' : 'A').entries[0].query,
    ]) {
      assert.notEqual(query, page.query);
      assert.throws(() => bindStatements(arm, {
        ...model, entries: [{ ...page, query }, ...others],
      }), /missing observer key for messages::log::authorized_page_sql/);
    }
  }
});

test('refuses missing, ambiguous and invisible observer keys', () => {
  const input = observation('A');
  const [target, ...others] = input.entries;
  assert.throws(() => bindStatements('A', { ...input, entries: others }), /missing observer key/);
  assert.throws(() => bindStatements('A', { ...input, entries: [...input.entries, { ...target, queryid: '17' }] }), /ambiguous observer key/);
  assert.throws(() => bindStatements('A', { ...input, entries: [...others, { ...target, query: null }] }), /missing observer key/);
  assert.doesNotThrow(() => bindStatements('A', {
    ...input, entries: [...input.entries, { ...target, dbid: 1 }, { ...target, userid: input.roles.refill }, { ...target, toplevel: false }],
  }));
});

test('rejects every pair of shared harness roles', () => {
  for (const arm of ['A', 'B'] as const) {
    const model = observation(arm);
    const { api, refill, purger } = model.roles;
    const shared = [
      ...[api, refill, purger].map(observer => ({ ...model, observer })),
      ...[{ refill: api }, { purger: api }, { purger: refill }].map(collision =>
        ({ ...model, roles: { ...model.roles, ...collision } })),
    ];
    for (const input of shared) {
      assert.throws(() => bindStatements(arm, input), /Invalid statement observer identity or harness roles/);
    }
  }
});

const postgres = process.env.REACTIONS_629_TEST_POSTGRES_CONTAINER;

test('reads live PostgreSQL keys and normalized query text under separate roles', { skip: !postgres }, () => {
  const name = 'r629_' + randomUUID().replaceAll('-', '');
  const api = name + '_api';
  const refill = name + '_refill';
  const purger = name + '_purger';
  const sql = (query: string, db = name) =>
    command('docker', ['exec', '-i', postgres!, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], query);
  sql(`CREATE ROLE ${api}; CREATE ROLE ${refill}; CREATE ROLE ${purger}; CREATE DATABASE ${name};`, 'postgres');
  try {
    sql(`CREATE EXTENSION pg_stat_statements;
      CREATE TABLE operation_receipts (organization_id uuid, created_at timestamptz);
      CREATE TABLE channel_message_sequences (organization_id uuid, channel_id uuid, seq bigint);
      GRANT SELECT ON channel_message_sequences TO ${api};
      GRANT SELECT ON operation_receipts TO ${purger};
      SET ROLE ${api};
      ${watermark}
      \\bind '00000000-0000-0000-0000-000000000001' '00000000-0000-0000-0000-000000000002'
      \\g
      SET ROLE ${purger};
      ${expireProbe}
      \\bind '00000000-0000-0000-0000-000000000001' '7 days' '1000'
      \\g
      ${roleProbe}
      \\bind 'owner'
      \\g`);
    const observed = readStatementObservation(sql, { api, refill, purger });
    const probe = observed.entries.find(row => row.query?.includes('SELECT data.expired'));
    assert.ok(probe?.query);
    assert.match(probe.query, /LIMIT \$\d+/);
    assert.equal(probe.userid, observed.roles.purger);
    const list = observed.entries.find(row => row.query?.startsWith('SELECT $1::text IN'));
    assert.ok(list?.query);
    assert.match(list.query, /\/\*, \.\.\. \*\//);
    assert.ok(matchesStatement(roleProbe, list.query));
    const mark = observed.entries.find(row => row.query === watermark)!;
    const model = observation('A');
    const userids = new Map(Object.entries(model.roles).map(([role, oid]) => [oid, observed.roles[role as keyof typeof model.roles]]));
    const entries = model.entries.map(entry => ({
      ...entry, dbid: observed.dbid, userid: userids.get(entry.userid)!,
    })).filter(entry => entry.query !== watermark && entry.query !== expireProbe);
    const bound = bindStatements('A', { ...observed, entries: [...entries, mark, probe] });
    const before = readStatementSnapshot(sql, {});
    assert.equal(before.instance, observed.instance);
    const key = bound.surfaces['rest-50'].bindings['SELECT seq FROM channel_message_sequences'];
    assert.deepEqual(key, { dbid: observed.dbid, userid: observed.roles.api, toplevel: true, queryid: mark.queryid });
    assert.ok(before.snapshot.entries.some(entry => entry.queryid === key.queryid && entry.calls === 1 && entry.statsSince));
  } finally {
    sql(`DROP DATABASE ${name}; DROP ROLE ${api}, ${refill}, ${purger};`, 'postgres');
  }
});

test('binds a SQL PREPARE representative under the refill role only', () => {
  const original = observation('A');
  const entries = original.entries.map(entry => entry.userid === original.roles.refill
    ? { ...entry, query: `PREPARE refill (uuid,uuid,bigint,bigint,bigint) AS ${entry.query}` }
    : entry);
  assert.doesNotThrow(() => bindStatements('A', { ...original, entries }));
  const wrappedApi = entries.map(entry => entry.userid === original.roles.api
    ? { ...entry, query: `PREPARE refill (uuid,uuid,bigint,bigint,bigint) AS ${entry.query}` }
    : entry);
  assert.throws(() => bindStatements('A', { ...original, entries: wrappedApi }), /missing observer key/);
});
