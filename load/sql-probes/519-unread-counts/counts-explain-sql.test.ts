import assert from 'node:assert/strict';
import test from 'node:test';
import { appRole, autoExplainSql, checkRole, parseSerial, queryInputs, serialSql } from './counts-explain-sql.ts';

const organization = '00000000-0000-4000-8000-000000000001';
const member = '00000000-0000-4000-8000-000000000002';
const channels = ['00000000-0000-4000-8000-000000000003'];
const role = {
  sessionUser: appRole, currentUser: appRole, rowSecurity: 'on', organization,
  isolation: 'repeatable read', readOnly: 'on', statementTimeout: '10s', jit: 'off',
  foreignChannels: 0, tables: Array.from({ length: 7 }, () => ({ force: true, active: true })),
};

test('checkRole accepts the runtime role with RLS, read-only isolation and production session settings', () => {
  assert.deepEqual(checkRole(JSON.stringify(role), organization), role);
});

const roleMismatches: [string, Partial<typeof role>][] = [
  ['session user', { sessionUser: 'fukulow' }],
  ['current user', { currentUser: 'fukulow' }],
  ['Organization context', { organization: member }],
  ['row security', { rowSecurity: 'off' }],
  ['isolation', { isolation: 'read committed' }],
  ['read-only transaction', { readOnly: 'off' }],
  ['statement timeout', { statementTimeout: '0' }],
  ['JIT', { jit: 'on' }],
  ['foreign Channels', { foreignChannels: 1 }],
  ['table count', { tables: role.tables.slice(1) }],
  ['FORCE RLS', { tables: [...role.tables.slice(1), { force: false, active: true }] }],
  ['active RLS', { tables: [...role.tables.slice(1), { force: true, active: false }] }],
];
for (const [name, mismatch] of roleMismatches) {
  test(`checkRole rejects incorrect ${name}`, () => {
    assert.throws(() => checkRole(JSON.stringify({ ...role, ...mismatch }), organization), /Runtime role/);
  });
}

const stack = { sql: () => JSON.stringify({ member, revision: '42', channels, topics: 0, mentionRows: 0 }) };
const inputs = (sql: string) => queryInputs(stack, { organization, channels }, sql);
const query = inputs('SELECT $1::uuid, $2::uuid, $3::bigint, $4::uuid[], $1::uuid');

test('pgbench SQL binds every valid occurrence and rejects parameters outside $1 through $4', () => {
  assert.match(query.bench, /SELECT :org::uuid, :reader::uuid, :revision::bigint, :channels::uuid\[\], :org::uuid;/);
  for (const parameter of ['$0', '$5', '$10', '$01']) {
    assert.throws(() => inputs(`SELECT $1, ${parameter}`), { message: `Unexpected parameter ${parameter}` });
  }
});

test('auto_explain sends only the sixth execution at log level', () => {
  const sql = autoExplainSql(query);
  const [warm, capture] = sql.split('SET client_min_messages = log;\n');
  assert.ok(warm.startsWith('SET client_min_messages = warning;\n'));
  assert.ok(warm.includes(query.prepare));
  const transaction = `${query.begin}\n${query.execute}\nCOMMIT;\n`;
  assert.ok(warm.endsWith(transaction.repeat(5)));
  assert.equal(warm.split(query.execute).length - 1, 5);
  assert.equal(capture, transaction);
});

const row = (missing = 'f', drift = 'f') => `${channels[0]}|10|1|${missing}|3|5|1|2|${drift}`;
const block = (name: string, ...lines: string[]) => [name, ...lines, 'END'].join('\n');

test('parseSerial rejects count drift and missing read positions independently', () => {
  for (const warm of [row('f', 't'), row('t', 'f')]) {
    assert.throws(() => parseSerial(block('WARM', warm), 2, 1), /Warm-up did not return a complete Channel list/);
  }
});

test('serial capture alternates PLAN and PLAIN and extracts timings and PREPARED counts', () => {
  assert.deepEqual(serialSql(query, 2).match(/(?<=^\\echo )(?:PLAN|PLAIN)$/gm), ['PLAN', 'PLAIN', 'PLAIN', 'PLAN']);
  const first = { Plan: { 'Node Type': 'Result' }, 'Execution Time': 2 };
  const second = { Plan: { 'Node Type': 'Nested Loop' }, 'Execution Time': 4 };
  const prepared = { parameter_types: ['uuid', 'uuid', 'bigint', 'uuid[]'], generic_plans: 0, custom_plans: 5 };
  const stdout = [
    block('WARM', row()),
    block('PLAN', JSON.stringify([first], null, 2), 'Time: 2.5 ms'),
    block('PLAIN', row(), 'Time: 1.5 ms'),
    block('PLAIN', row(), 'Time: 3.5 ms'),
    block('PLAN', JSON.stringify([second], null, 2), 'Time: 4.5 ms'),
    block('PREPARED', JSON.stringify(prepared)),
  ].join(`\n${organization}\n`);
  assert.deepEqual(parseSerial(stdout, 2, 1), {
    plans: [{ plan: first, ms: 2.5 }, { plan: second, ms: 4.5 }],
    plainMs: [1.5, 3.5], prepared, unread: 5, mentionUnread: 2,
  });
});
