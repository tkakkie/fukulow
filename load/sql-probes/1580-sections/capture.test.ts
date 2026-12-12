import assert from 'node:assert/strict';
import { test } from 'node:test';
import { begin, parseCapture, rollback } from './capture.ts';
import { replay, serialScript } from './replay.ts';
import { parseSerial } from './sql-lane.ts';

const context = "SELECT set_config('fukulow.organization_id', $1, true)";
const role = 'SELECT role FROM (SELECT id, membership_revision, role FROM users WHERE organization_id = $1 AND id = $2 AND membership_revision = $3) u';
const generation = 'SELECT generation FROM member_section_generations WHERE organization_id=$1 AND member_id=$2';
const sections = 'SELECT id, name FROM member_sections WHERE organization_id=$1 AND member_id=$2 ORDER BY position, id';
const mutes = 'SELECT channel_id FROM channel_mutes WHERE organization_id=$1 AND member_id=$2';
const visible = 'SELECT c.id, p.section_id FROM (SELECT id FROM users WHERE organization_id=$1 AND id=$2 AND membership_revision=$3) u\n' +
  'LEFT JOIN LATERAL (SELECT section_id, position FROM member_section_placements WHERE organization_id=$1 AND member_id=$2) p ON true ORDER BY p.position NULLS LAST';
const expected = {
  organization: 'aaaaaaaa-0000-4000-8000-000000000001', member: 'bbbbbbbb-0000-4000-8000-000000000001',
  revision: '4', candidate: true,
};
const args = [expected.organization, expected.member, expected.revision];
const lookup = new Map([[context, 1], [role, 3], [generation, 2], [sections, 2], [mutes, 2], [visible, 3]]);
const row = (message: string, detail?: string, session_id = '1.a') => JSON.stringify({ user: 'fukulow_app', session_id, message, detail });
const boundary = (sql: string, session?: string) => row('statement: ' + sql, undefined, session);
const plan = { 'Node Type': 'Result', 'Shared Hit Blocks': 3, 'Shared Read Blocks': 1 };
function statement(sql: string, override = args) {
  const parameters = override.slice(0, lookup.get(sql)).map((arg, i) => `$${i + 1} = '${arg}'`).join(', ');
  const body = JSON.stringify({ 'Query Text': sql, 'Query Parameters': parameters, Plan: plan });
  return [row('execute sqlx_s_13: ' + sql, 'parameters: ' + parameters), row('duration: 0.002 ms  plan:\n' + body)];
}
function records(candidate: boolean) {
  return [boundary(begin), boundary(begin, 'other'), ...[context, role, generation, sections, ...(candidate ? [mutes] : []), visible]
    .flatMap(sql => statement(sql)), boundary(rollback, 'other'), boundary(rollback)];
}

for (const candidate of [true, false]) test('captures the entire ' + (candidate ? 'candidate' : 'base') + ' layout snapshot with original binds', () => {
  const capture = parseCapture(records(candidate).join('\n'), { ...expected, candidate })!;
  const statements = [context, role, generation, sections, ...(candidate ? [mutes] : []), visible];
  assert.deepEqual(capture.queries.map(query => query.sql), statements);
  assert.deepEqual(capture.queries.map(query => query.args), statements.map(sql => args.slice(0, lookup.get(sql))));
  assert.deepEqual([capture.begin, capture.rollback], [begin, rollback]);
  const script = replay(capture);
  assert.equal(script.plain.length, statements.length + 2);
  assert.equal(script.plain[0], begin + ';');
  assert.equal(script.plain.at(-1), rollback + ';');
  assert.ok(script.prepare.includes('PREPARE layout_2 AS\n' + role));
  assert.ok(script.plain[2].includes(args.map(arg => "'" + arg + "'").join(', ')));
  assert.equal(script.bench.split('\n').filter(line => line.startsWith('EXECUTE ')).length, statements.length);
  assert.match(script.bench, /ROLLBACK;\n$/);
  const serial = serialScript(script, 20);
  assert.equal(serial.match(/^\\echo WARM$/gm)?.length, 1);
  assert.equal(serial.match(/^\\echo PLAIN$/gm)?.length, 20);
  assert.equal(serial.match(/^EXPLAIN \(ANALYZE, BUFFERS, FORMAT JSON\)/gm)?.length, 20 * statements.length);
  assert.equal(serial.match(/^ROLLBACK;$/gm)?.length, 41);
});

test('capture rejects a changed bind, missing statement or plan, COMMIT and an ambiguous request', () => {
  const log = records(true);
  assert.equal(parseCapture(log.slice(0, -1).join('\n'), expected), undefined);
  assert.throws(() => parseCapture([...log.slice(0, -1), boundary('COMMIT')].join('\n'), expected), /ROLLBACK/);
  assert.throws(() => parseCapture(log.filter(line => !line.includes(mutes)).join('\n'), expected), /incomplete/);
  assert.throws(() => parseCapture(log.filter(line => !(line.includes(mutes) && line.includes('duration:'))).join('\n'), expected), /auto_explain/);
  assert.throws(() => parseCapture(log.join('\n'), { ...expected, revision: '9' }), /parameters/);
  assert.throws(() => parseCapture([...log, ...log].join('\n'), expected), /Expected one/);
});

test('plain SQL median includes both transaction boundaries and averages the middle samples', () => {
  const capture = parseCapture(records(true).join('\n'), expected)!;
  const channel = 'channel';
  const samples = [1, 2, 4, 8];
  const plain = samples.map(ms => ['PLAIN', ...Array(capture.queries.length + 2).fill(`Time: ${ms} ms`), 'END'].join('\n'));
  const plans = Array(samples.length * capture.queries.length).fill(
    ['PLAN', JSON.stringify([{ Plan: plan, 'Execution Time': 0.4 }]), 'Time: 1 ms', 'END'].join('\n'));
  const prepared = JSON.stringify(capture.queries.map((_, i) => ({ name: 'layout_' + i, generic_plans: 4, custom_plans: 5 })));
  const warm = ['WARM', 'member', channel + '|', 'END'];
  const output = [...warm, ...plain, ...plans, 'PREPARED', prepared, 'END'].join('\n');
  const parsed = parseSerial(output, capture, samples.length, [channel]);
  assert.deepEqual(parsed.plainSamples, [8, 16, 32, 64]);
  assert.equal(parsed.plain.p50, 24);
  assert.deepEqual(parsed.statements[0].sharedReadBlocks, [1, 1, 1, 1]);
  assert.deepEqual(parsed.statements[0].nodeTypes, ['Result']);
  assert.throws(() => parseSerial(output.replace('Time: 1 ms', ''), capture, samples.length, [channel]), /sampling/);
  assert.throws(() => parseSerial(output, capture, samples.length, ['missing']), /different Channels/);
});
