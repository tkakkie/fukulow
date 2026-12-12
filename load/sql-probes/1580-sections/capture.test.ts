import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { begin, parseCapture, rollback } from './capture.ts';
import { replay, serialScript } from './replay.ts';
import { parseSerial } from './sql-lane.ts';

// Second Mac smoke, base 492fcca4. Unused log fields and plan metrics were trimmed and the token hash was redacted.
const baseLog = readFileSync(new URL('./fixtures/smoke2-base.jsonl', import.meta.url), 'utf8').trimEnd().split('\n');
const expected = {
  organization: 'ef753460-ee64-4951-803e-c9be0126d8b6', member: '15790000-0000-4000-8000-000000000001',
  revision: '0', candidate: false,
};
const orgMember = [expected.organization, expected.member];
const memberBind = [...orgMember, expected.revision];
const baseStatements = [9, 11, 13, 15, 17].map(i => (JSON.parse(baseLog[i]).message as string).replace(/^execute sqlx_s_\d+: /, ''));
const mutes = 'SELECT channel_id FROM channel_mutes WHERE organization_id=$1 AND member_id=$2';
const plan = { 'Node Type': 'Result', 'Shared Hit Blocks': 3, 'Shared Read Blocks': 1 };

function candidateLog() {
  const [sections, sectionsPlan] = baseLog.slice(15, 17);
  const mute = JSON.parse(sections);
  mute.message = 'execute sqlx_s_13: ' + mutes;
  const mutePlan = JSON.parse(sectionsPlan);
  mutePlan.message = mutePlan.message.replace(baseStatements[3], mutes);
  return [...baseLog.slice(0, 17), JSON.stringify(mute), JSON.stringify(mutePlan), ...baseLog.slice(17)];
}

test('the real log skips the Member lookup snapshot and waits for the layout rollback', () => {
  assert.equal(parseCapture(baseLog.slice(0, 8).join('\n'), expected), undefined);
  assert.equal(parseCapture(baseLog.slice(0, -1).join('\n'), expected), undefined);
  const capture = parseCapture(baseLog.join('\n'), expected)!;
  assert.deepEqual([capture.begin, capture.rollback], [begin, rollback]);
  assert.deepEqual(capture.queries.map(query => query.sql), baseStatements);
  assert.deepEqual(capture.queries.map(query => query.args), [[expected.organization], memberBind, orgMember, orgMember, memberBind]);
  assert.ok(capture.queries.every(query => query.plan.Plan['Node Type']));
});

test('candidate capture inserts the channel_mutes read before the visible Channel read', () => {
  const log = candidateLog();
  const candidate = { ...expected, candidate: true };
  const capture = parseCapture(log.join('\n'), candidate)!;
  const statements = [...baseStatements.slice(0, 4), mutes, baseStatements[4]];
  assert.deepEqual(capture.queries.map(query => query.sql), statements);
  assert.deepEqual(capture.queries.map(query => query.args), [[expected.organization], memberBind, orgMember, orgMember, orgMember, memberBind]);
  assert.throws(() => parseCapture(log.join('\n'), expected), /incomplete/);
  assert.throws(() => parseCapture(baseLog.join('\n'), candidate), /incomplete/);
  const reordered = [...log.slice(0, 17), ...log.slice(19, 21), ...log.slice(17, 19), log[21]];
  assert.throws(() => parseCapture(reordered.join('\n'), candidate), /statement 5/);

  const script = replay(capture);
  assert.equal(script.plain.length, statements.length + 2);
  assert.equal(script.plain[0], begin + ';');
  assert.equal(script.plain.at(-1), rollback + ';');
  assert.ok(script.prepare.includes('PREPARE layout_2 AS\n' + baseStatements[1]));
  assert.ok(script.plain[2].includes(memberBind.map(arg => "'" + arg + "'").join(', ')));
  assert.equal(script.bench.split('\n').filter(line => line.startsWith('EXECUTE ')).length, statements.length);
  assert.match(script.bench, /ROLLBACK;\n$/);
  const serial = serialScript(script, 20);
  assert.equal(serial.match(/^\\echo WARM$/gm)?.length, 1);
  assert.equal(serial.match(/^\\echo PLAIN$/gm)?.length, 20);
  assert.equal(serial.match(/^EXPLAIN \(ANALYZE, BUFFERS, FORMAT JSON\)/gm)?.length, 20 * statements.length);
  assert.equal(serial.match(/^ROLLBACK;$/gm)?.length, 41);
});

test('capture requires the exact SQL, binds and corresponding auto_explain plan', () => {
  const parse = (rows: string[]) => parseCapture(rows.join('\n'), expected);
  const change = (indices: number[], from: string, to: string) =>
    baseLog.map((line, i) => indices.includes(i) ? line.replace(from, to) : line);
  assert.throws(() => parse(change([9], 'Parameters: ', 'parameters: ')), /statement 1/);
  assert.throws(() => parse(change([11], "$3 = '0'", "$3 = '1'")), /statement 2/);
  assert.throws(() => parse(change([12], "$3 = '0'", "$3 = '1'")), /statement 2/);
  assert.throws(() => parse(change([11, 12], 'deactivated_at IS NULL', 'deactivated_at IS NOT NULL')), /statement 2/);
  assert.throws(() => parse(change([17, 18], 'OFFSET 0', 'OFFSET 1')), /statement 5/);
  assert.throws(() => parse(change([18], 'OFFSET 0', 'OFFSET 1')), /plan does not match log_statement/);
  assert.throws(() => parse(baseLog.filter((_, i) => i !== 18)), /statement 5/);
  assert.throws(() => parse(baseLog.filter((_, i) => i !== 13 && i !== 14)), /incomplete/);
  assert.throws(() => parse(change([19], 'ROLLBACK', 'COMMIT')), /ROLLBACK/);
  assert.throws(() => parse([...baseLog, ...baseLog]), /Expected one/);
});

test('plain SQL median includes both transaction boundaries and averages the middle samples', () => {
  const capture = parseCapture(candidateLog().join('\n'), { ...expected, candidate: true })!;
  const channel = 'channel';
  const samples = [1, 2, 4, 8];
  const plain = samples.map(ms => ['PLAIN', ...Array(capture.queries.length + 2).fill('Time: ' + ms + ' ms'), 'END'].join('\n'));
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
