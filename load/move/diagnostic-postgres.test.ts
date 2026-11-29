import assert from 'node:assert/strict';
import test from 'node:test';
import { dbCommand } from '../slice5/stack.ts';
import { channelListCountsDelta, parsePostgresSample, parseTableSample, redactPostgresLog } from './diagnostic-postgres-evidence.ts';
import { parseCommittedMessages } from './diagnostic-postgres.ts';
import { committedMessagesSql, type Fixture } from './fixture.ts';

const id = '-9223372036854775808';
const row = (calls: number, execMs: number, sinceMs = 1_000) => ({ id, calls, execMs, sinceMs });
const sample = (at: number, counts: ReturnType<typeof row>[], resetMs = 200, dealloc = 0) =>
  parsePostgresSample(JSON.stringify({ at, counts, resetMs, dealloc, activity: [] }));

test('Channel-list counts deltas keep precise query IDs and do not average zero calls', () => {
  const before = sample(5_000, [row(5, 30)]);
  const after = sample(10_000, [row(15, 55)]);
  assert.deepEqual(channelListCountsDelta(before, after), { fromMs: 5_000, toMs: 10_000, statsReset: false, evicted: false,
    rows: [{ queryId: id, status: 'ok', calls: 10, execMs: 25, meanExecMs: 2.5 }] });
  assert.deepEqual(channelListCountsDelta(after, sample(15_000, [row(15, 55)])).rows,
    [{ queryId: id, status: 'ok', calls: 0, execMs: 0, meanExecMs: null }]);
});

test('resets between statement samples never become deltas, even when the counters have already recovered', () => {
  const before = sample(5_000, [row(5, 30)]);
  const reset = { queryId: id, status: 'reset', calls: null, execMs: null, meanExecMs: null };
  const global = channelListCountsDelta(before, sample(10_000, [row(16, 80, 5_500)], 5_500));
  assert.equal(global.statsReset, true);
  assert.deepEqual(global.rows, [reset]);
  assert.deepEqual(channelListCountsDelta(before, sample(10_000, [row(16, 80, 5_500)])).rows, [reset]);
  assert.deepEqual(channelListCountsDelta(before, sample(10_000, [row(4, 80)])).rows, [reset]);
  assert.deepEqual(channelListCountsDelta(before, sample(10_000, [row(16, 20)])).rows, [reset]);
  assert.equal(channelListCountsDelta(sample(10_000, [row(16, 80, 5_500)], 5_500),
    sample(15_000, [row(18, 84, 5_500)], 5_500)).rows[0].meanExecMs, 2);
});

test('new statements may start at zero, while evictions and absent statements leave missing intervals', () => {
  const empty = sample(5_000, []);
  const first = sample(10_000, [row(5, 20, 5_001)]);
  assert.equal(channelListCountsDelta(empty, first).rows[0].calls, 5);
  const eviction = channelListCountsDelta(empty, sample(10_000, [row(5, 20, 5_001)], 200, 1));
  assert.equal(eviction.evicted, true);
  assert.equal(eviction.rows[0].calls, null);
  assert.equal(channelListCountsDelta(empty, sample(10_000, [row(5, 20)])).rows[0].status, 'missing');
  assert.equal(channelListCountsDelta(first, sample(15_000, [])).rows[0].status, 'missing');
});

test('activity and table projections discard query text, user details and unrelated fields', () => {
  const activity = [
    { backend: 'autovacuum worker', state: null, type: 'IO', event: 'DataFileRead', id: null, n: 1 },
    { backend: 'client backend', state: 'idle', type: 'Client', event: 'ClientRead', id, n: 2 },
    { backend: 'Unknown_Secret', state: 'private Message', type: 'Extension', event: 'Credential', id, n: 1 },
  ];
  const raw = JSON.stringify({ at: 3, resetMs: null, dealloc: 0, activity: activity.map(item =>
    ({ ...item, query: 'private Message', usename: 'Credential' })),
  counts: [{ ...row(5, 15), query: 'SELECT $1', parameters: ['Credential'] }] });
  const parsed = parsePostgresSample(raw);
  assert.deepEqual(parsed.backends, [
    { backend: 'autovacuum worker', state: null, waitType: 'IO', waitEvent: 'DataFileRead', queryId: null, count: 1 },
    { backend: 'client backend', state: 'idle', waitType: 'Client', waitEvent: 'ClientRead', queryId: id, count: 2 },
    { backend: 'other', state: 'other', waitType: 'Extension', waitEvent: 'other', queryId: id, count: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(parsed), /SELECT|Credential|Secret|private/);
  assert.throws(() => sample(5_000, [row(1, 1), row(2, 2)]), /Duplicate/);
  const table = { schema: 'public', table: 'messages', inserted: 5, updated: 3, hotUpdated: 2, deleted: 0, live: 5, dead: 1,
    autovacuumCount: 1, autoanalyzeCount: 0, lastAutovacuumMs: 2, lastAutoanalyzeMs: null };
  const tables = { at: 3, logAutovacuumMinDurationMs: 0, tables: [table] };
  assert.deepEqual(parseTableSample(JSON.stringify({ ...tables, tables: [{ ...table, password: 'Credential' }] })), tables);
});

test('database logs keep only allowlisted maintenance headings and numeric details', () => {
  const ts = '2026-11-29T00:00:00.001234567Z ';
  const header = ts + '2026-11-29 00:00:00.001 UTC [42] LOG:';
  const error = header.replace('LOG:', 'ERROR:');
  const vacuum = header + '  automatic aggressive vacuum of table "fukulow.public.messages": index scans: 1';
  const analyze = header + '  automatic analyze of table "fukulow.public.channels"';
  const cpu = ts + '\tsystem usage: CPU: user: 0.02 s, system: 0.01 s, elapsed: 0.03 s';
  const pages = ts + '\tpages: 0 removed, 10 remain, 5 scanned (50.00% of total)';
  const raw = [vacuum + ', credential', cpu, pages, ts + '\tcredential secret from bind',
    error + '  duplicate value contains private Message', ts + 'DETAIL: parameters: credential',
    ts + 'STATEMENT: SELECT secret', cpu, analyze, header + '  automatic vacuum of table "bad secret":', ''].join('\n');
  assert.deepEqual(redactPostgresLog(raw), {
    lines: [vacuum.replace('LOG:  ', 'LOG: '), cpu, pages, error + ' [detail redacted]',
      analyze.replace('LOG:  ', 'LOG: '), header + ' [detail redacted]'],
    vacuumEvents: 2, redactedLines: 6,
  });
});

test('committed Message observations are scoped to the hot Channel and fixture sequence', () => {
  const organization = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', channel = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const data = { organization, chain: { channel } } as Fixture;
  const sql = committedMessagesSql(data, 12);
  assert.match(sql, new RegExp(`FROM messages WHERE organization_id = '${organization}' AND channel_id = '${channel}'\\s+AND seq > 12`));
  assert.throws(() => committedMessagesSql(data, NaN), /Invalid fixture start/);
  assert.throws(() => committedMessagesSql({ ...data, organization: 'invalid' }, 12), /Unexpected fixture UUID/);
  assert.deepEqual(parseCommittedMessages('{"at":120,"count":0,"body":"private Message"}'), { at: 120, count: 0 });
  assert.throws(() => parseCommittedMessages('{"at":120,"count":-1}'), /Invalid committed Message count/);
});

test('autovacuum logging is enabled only on the diagnostic DB command', () => {
  assert.ok(!dbCommand().includes('log_autovacuum_min_duration=0'));
  assert.deepEqual(dbCommand(true), [...dbCommand(), '-c', 'log_autovacuum_min_duration=0']);
});
