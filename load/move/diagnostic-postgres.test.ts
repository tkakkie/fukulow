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
  const pages = ts + '\tpages: 0 removed, 10 remain, 5 scanned (50.00% of total), 0 eagerly scanned';
  const raw = [vacuum + ', credential', cpu, pages, ts + '\tcredential secret from bind',
    error + '  duplicate value contains private Message', ts + 'DETAIL: parameters: credential',
    ts + 'STATEMENT: SELECT secret', cpu, analyze, header + '  automatic vacuum of table "bad secret":', ''].join('\n');
  assert.deepEqual(redactPostgresLog(raw), {
    lines: [vacuum.replace('LOG:  ', 'LOG: '), cpu, pages, error + ' [detail redacted]',
      analyze.replace('LOG:  ', 'LOG: '), header + ' [detail redacted]'],
    vacuumEvents: 2, redactedLines: 6,
  });
});

test('PostgreSQL 18.6 autovacuum and autoanalyze logs retain all numeric continuations', () => {
  // Captured with docker logs --timestamps from the pinned image, with synthetic names.
  const time = '2026-11-29T11:50:33.728413501Z ';
  const vacuum = '2026-11-29 11:50:33.727 UTC [98] LOG:';
  const analyze = '2026-11-29 11:50:33.789 UTC [98] LOG:';
  const relation = '"fixture.public.sample_table"';
  const detail = (line: string) => time + '\t' + line;
  const vacuumDetails = [
    'pages: 0 removed, 259 remain, 259 scanned (100.00% of total), 0 eagerly scanned',
    'tuples: 3333 removed, 6667 remain, 0 are dead but not yet removable',
    'removable cutoff: 768, which was 0 XIDs old when operation ended',
    'new relfrozenxid: 768, which is 15 XIDs ahead of previous value',
    'frozen: 259 pages from table (100.00% of total) had 6667 tuples frozen',
    'visibility map: 259 pages set all-visible, 259 pages set all-frozen (0 were all-visible)',
    'index scan needed: 259 pages from table (100.00% of total) had 8333 dead item identifiers removed',
  ].map(detail);
  const vacuumUsage = [
    'avg read rate: 0.000 MB/s, avg write rate: 0.156 MB/s',
    'buffer usage: 891 hits, 0 reads, 3 dirtied',
    'WAL usage: 836 records, 3 full page images, 130802 bytes, 0 buffers full',
    'system usage: CPU: user: 0.00 s, system: 0.00 s, elapsed: 0.15 s',
  ].map(detail);
  const analyzeUsage = [
    'avg read rate: 1.386 MB/s, avg write rate: 0.378 MB/s',
    'buffer usage: 434 hits, 11 reads, 3 dirtied',
    'WAL usage: 4 records, 3 full page images, 13179 bytes, 0 buffers full',
    'system usage: CPU: user: 0.00 s, system: 0.00 s, elapsed: 0.06 s',
  ].map(detail);
  const vacuumEvent = 'automatic vacuum of table ' + relation + ': index scans: 1';
  const analyzeEvent = 'automatic analyze of table ' + relation;
  const raw = [
    time + vacuum + '  ' + vacuumEvent,
    ...vacuumDetails,
    detail('index "sample_index": pages: 57 in total, 0 newly deleted, 0 currently deleted, 0 reusable'),
    ...vacuumUsage,
    time + analyze + '  ' + analyzeEvent,
    ...analyzeUsage,
    detail('buffer usage: 434 hits, 11 reads, 3 dirtied with private data'),
    time + '2026-11-29 11:50:33.789 UTC [98] STATEMENT:  SELECT private_data',
    analyzeUsage[1],
  ].join('\n');
  assert.deepEqual(redactPostgresLog(raw), {
    lines: [
      time + vacuum + ' ' + vacuumEvent, ...vacuumDetails, ...vacuumUsage,
      time + analyze + ' ' + analyzeEvent, ...analyzeUsage,
    ],
    vacuumEvents: 2, redactedLines: 4,
  });
});

test('PostgreSQL 18.6 conditional autovacuum counters use numeric fields', () => {
  const time = '2026-11-29T11:50:33.728413501Z ';
  const header = time + '2026-11-29 11:50:33.727 UTC [98] LOG:';
  const event = 'automatic aggressive vacuum to prevent wraparound of table "fixture.public.sample_table": index scans: 0';
  const details = [
    'tuples missed: 12 dead from 2 pages not removed due to cleanup lock contention',
    'new relminmxid: 20, which is 3 MXIDs ahead of previous value',
    'index scan not needed: 0 pages from table (0.00% of total) had 0 dead item identifiers removed',
    'index scan bypassed: 2 pages from table (1.00% of total) have 12 dead item identifiers',
    'index scan bypassed by failsafe: 2 pages from table (1.00% of total) have 12 dead item identifiers',
    'delay time: 15.250 ms',
    'I/O timings: read: 1.002 ms, write: 0.000 ms',
  ].map(line => time + '\t' + line);
  assert.deepEqual(redactPostgresLog([header + '  ' + event, ...details].join('\n')), {
    lines: [header + ' ' + event, ...details],
    vacuumEvents: 1, redactedLines: 0,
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

test('buffer usage lines in the older "misses" wording are kept, with trailing text still redacted', () => {
  const time = '2026-11-29T11:50:33.728413501Z ';
  const header = time + '2026-11-29 11:50:33.727 UTC [98] LOG:';
  const event = 'automatic analyze of table "fixture.public.sample_table"';
  const kept = time + '\tbuffer usage: 120 hits, 4 misses, 2 dirtied';
  const leaked = time + '\tbuffer usage: 120 hits, 4 misses, 2 dirtied with private data';
  assert.deepEqual(redactPostgresLog([header + '  ' + event, kept, leaked].join('\n')), {
    lines: [header + ' ' + event, kept], vacuumEvents: 1, redactedLines: 1,
  });
});
