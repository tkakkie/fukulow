import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { command } from '../slice5/stack.ts';
import type { Arm } from './config.ts';
import { bindStatements } from './statement-bindings.ts';
import { readStatementObservation, readStatementSnapshot, type StatementObservation } from './statement-observer.ts';
import { statementShape, statementSources } from './statement-sources.ts';

const scope = (sql: string) => `WITH fukulow_context AS MATERIALIZED (SELECT set_config($30, $1::uuid::text, $31) AS id)
  SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (${sql}) scoped WHERE fukulow_context.id IS NOT NULL OFFSET $35) data`;
const watermark = 'SELECT seq FROM channel_message_sequences WHERE organization_id = $1 AND channel_id = $2';
const expireProbe = /const HAS_EXPIRED_SQL: &str = "([^"]+)";/.exec(
  readFileSync(new URL('../../server/src/messages/receipts.rs', import.meta.url), 'utf8'),
)![1];
const page = (arm: Arm, authorized: boolean) => {
  const access = authorized ? 'WITH access AS MATERIALIZED (SELECT true AS visible) SELECT access.visible,m.* FROM access LEFT JOIN LATERAL (' : '';
  const scan = arm === 'A' ? 'WITH candidates AS (' : 'WITH log_page AS MATERIALIZED (';
  const bounds = authorized ? '$4 AND event_seq>$5 AND event_seq<=$6 AND access.visible' : '$2 AND event_seq>$3 AND event_seq<=$4';
  const reactions = arm === 'A' ? ', reaction_states AS MATERIALIZED (SELECT 1)' : '';
  return scope(`WITH mention_page AS MATERIALIZED (${access}${scan}
    SELECT * FROM channel_log
    WHERE organization_id=$1 AND channel_id=${bounds})${reactions} SELECT * FROM log_page
    ${authorized ? ') m ON true ORDER BY m.event_seq' : ''}) SELECT p.*, x AS history_generation FROM mention_page p
    LEFT JOIN LATERAL (SELECT 1 FROM message_mentions WHERE organization_id=$1) ms ON true ORDER BY p.event_seq`) + ' ORDER BY event_seq';
};

function observation(arm: Arm): StatementObservation {
  const sql = [
    page(arm, true),
    'SELECT s.account_id, u.id, u.name, u.role, o.name, u.membership_revision FROM account_sessions s LEFT JOIN users u ON true WHERE s.token_hash = $1 AND s.expires_at > now()',
    scope('SELECT visible FROM (SELECT true AS visible) visibility'),
    scope("WITH timeout AS MATERIALIZED (SELECT set_config($3,$4,$5)) SELECT pg_advisory_xact_lock_shared(hashtextextended($1::uuid::text || $2::uuid::text,$6)) FROM timeout"),
    watermark,
    scope('SELECT (SELECT visible FROM (SELECT true AS visible) visibility) AS visible, (SELECT history_generation FROM organizations WHERE organization_id=$1) AS history_generation'),
    scope('SELECT COALESCE(true,false) FROM unnest($2::uuid[], $3::bigint[], $4::uuid[]) WITH ORDINALITY r(member_id,revision,channel_id,n) ORDER BY r.n') + ' ORDER BY n',
    page(arm, false),
    scope('SELECT v.id,v.membership_revision,v.visible FROM UNNEST($3::uuid[], $4::bigint[]) candidate(id,revision) CROSS JOIN LATERAL (SELECT 1 OFFSET $40) v'),
    ...(arm === 'A' ? [
      'SELECT public.fukulow_receipt_discovery_organizations($1)',
      expireProbe,
      'WITH expired AS MATERIALIZED (SELECT ctid FROM operation_receipts) DELETE FROM operation_receipts r WHERE r.organization_id=$1 AND r.ctid = ANY(ARRAY(SELECT ctid FROM expired)) AND EXISTS (SELECT 1 FROM expired)',
    ] : [
      'SELECT public.fukulow_next_maintenance_organization($1)',
      'WITH expired AS MATERIALIZED (SELECT actor, operation_id FROM operation_receipts) DELETE FROM operation_receipts r USING expired e WHERE r.organization_id=$1 AND r.actor=e.actor AND r.operation_id=e.operation_id',
    ]),
  ];
  return {
    instance: 'test-instance', dbid: 10, observer: 11, roles: { api: 12, refill: 13, purger: 12 },
    entries: sql.map((query, i) => ({
      dbid: 10, userid: i === 7 || i === 8 ? 13 : 12, toplevel: true, calls: 1, query,
      queryid: String(-9_223_372_036_854_775_807n + BigInt(i)),
    })),
  };
}

test('binds each preregistered statement for both arms with the unrounded PostgreSQL key', () => {
  for (const arm of ['A', 'B'] as const) {
    const { surfaces } = bindStatements(arm, observation(arm));
    assert.equal(surfaces['rest-50'].matches.length, arm === 'A' ? 8 : 7);
    assert.equal(surfaces.websocket.bindings['messages::log::authorized_page_sql (scoped, generic plan)'].queryid, '-9223372036854775807');
    assert.equal(surfaces['shared-refill'].bindings['messages::log::replay_page_sql (scoped)'].userid, 13);
  }
});

test('accepts PostgreSQL representative text with independently numbered parameter occurrences', () => {
  const model = observation('A');
  const entries = model.entries.map(entry => {
    let ordinal = 0;
    const query = entry.query?.replace(/\$\d+/g, () => '$' + ++ordinal) ?? null;
    return { ...entry, query };
  });
  assert.doesNotThrow(() => bindStatements('A', { ...model, entries }));
});

test('refuses missing, ambiguous and invisible observer keys', () => {
  const input = observation('A');
  const [target, ...others] = input.entries;
  assert.throws(() => bindStatements('A', { ...input, entries: others }), /missing observer key/);
  assert.throws(() => bindStatements('A', { ...input, entries: [...input.entries, { ...target, queryid: '17' }] }), /ambiguous observer key/);
  assert.throws(() => bindStatements('A', { ...input, entries: [...others, { ...target, query: null }] }), /missing observer key/);
  assert.doesNotThrow(() => bindStatements('A', {
    ...input, entries: [...input.entries, { ...target, dbid: 1 }, { ...target, userid: 14 }, { ...target, toplevel: false }],
  }));
});

const postgres = process.env.REACTIONS_629_TEST_POSTGRES_CONTAINER;

test('reads live PostgreSQL keys and normalized query text under separate roles', { skip: !postgres }, () => {
  const name = 'r629_' + randomUUID().replaceAll('-', '');
  const api = name + '_api';
  const refill = name + '_refill';
  const sql = (query: string, db = name) =>
    command('docker', ['exec', '-i', postgres!, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], query);
  sql(`CREATE ROLE ${api}; CREATE ROLE ${refill}; CREATE DATABASE ${name};`, 'postgres');
  try {
    sql(`CREATE EXTENSION pg_stat_statements;
      CREATE TABLE operation_receipts (organization_id uuid, created_at timestamptz);
      CREATE TABLE channel_message_sequences (organization_id uuid, channel_id uuid, seq bigint);
      GRANT SELECT ON operation_receipts, channel_message_sequences TO ${api};
      SET ROLE ${api};
      ${watermark}
      \\bind '00000000-0000-0000-0000-000000000001' '00000000-0000-0000-0000-000000000002'
      \\g
      ${expireProbe}
      \\bind '00000000-0000-0000-0000-000000000001' '7 days' '1000'
      \\g`);
    const observed = readStatementObservation(sql, { api, purger: api, refill });
    const probe = observed.entries.find(row => row.query?.includes('SELECT data.expired'));
    assert.ok(probe?.query);
    assert.match(probe.query, /LIMIT \$\d+/);
    assert.equal(statementSources['messages::receipts::HAS_EXPIRED_SQL']!(statementShape(probe.query), 'A'), true);
    assert.equal(probe.userid, observed.roles.purger);
    const mark = observed.entries.find(row => row.query === watermark)!;
    const model = observation('A');
    const entries = model.entries.map(entry => ({
      ...entry, dbid: observed.dbid, userid: entry.userid === model.roles.api ? observed.roles.api : observed.roles.refill,
    })).filter(entry => entry.query !== watermark && entry.query !== expireProbe);
    const bound = bindStatements('A', { ...observed, entries: [...entries, mark, probe] });
    const before = readStatementSnapshot(sql, {});
    assert.equal(before.instance, observed.instance);
    const key = bound.surfaces['rest-50'].bindings['SELECT seq FROM channel_message_sequences'];
    assert.deepEqual(key, { dbid: observed.dbid, userid: observed.roles.api, toplevel: true, queryid: mark.queryid });
    assert.ok(before.snapshot.entries.some(entry => entry.queryid === key.queryid && entry.calls === 1 && entry.statsSince));
  } finally {
    sql(`DROP DATABASE ${name}; DROP ROLE ${api}, ${refill};`, 'postgres');
  }
});
