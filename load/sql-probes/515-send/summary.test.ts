import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Attempt } from './client.ts';
import { arms, p1Bodies } from './config.ts';
import { messagePlans, statementDelta, type Commit } from './database.ts';
import { distribution, p1Comparison, phaseDistributions, statementSummary, termSummary, tracesFromLogs, triggerSummary,
  verifyCommits, walPerCommit, type Trace } from './summary.ts';

const commits: Commit[] = [{ key: 'a', id: 'a-message', seq: 26, termRows: 1 },
  { key: 'b', id: 'b-message', seq: 27, termRows: 80 }];
const attempts: Attempt[] = commits.map(({ key, id }, iteration) => ({ key, id, iteration, status: 201, startedMs: 0, elapsedMs: 0 }));

test('run WAL uses only verified commits as its divisor', () => {
  verifyCommits(attempts, commits, 25);
  assert.equal(walPerCommit(1001, commits.length), 500.5);
  assert.throws(() => walPerCommit(1001, 0), /unavailable/);
  assert.throws(() => walPerCommit(NaN, 2), /unavailable/);
  assert.throws(() => verifyCommits(attempts, commits.slice(1), 25), /counts differ/);
  assert.throws(() => verifyCommits(attempts, [{ ...commits[0], id: 'wrong' }, commits[1]], 25), /id, sequence/);
  assert.throws(() => verifyCommits(attempts, [commits[0], commits[0]], 25), /id, sequence/);
});

test('measured term rows report counts and nearest-rank percentiles', () => {
  assert.deepEqual(termSummary('A', commits),
    { total: 81, perCommit: { samples: 2, mean: 40.5, p50: 1, p95: 80, p99: 80, max: 80 } });
  assert.deepEqual(termSummary('A1266', commits), termSummary('A', commits));
  assert.throws(() => termSummary('A1266', [{ ...commits[0], termRows: 0 }]), /arm schema/);
  assert.equal(termSummary('B', commits.map(c => ({ ...c, termRows: 0 }))).perCommit.p95, 0);
  assert.throws(() => termSummary('B', commits), /arm schema/);
  assert.equal(distribution([]).p95, null);
});

const trace = (key: string, commitNs: number): Trace => ({ key, ok: true, phases: [
  ['preflight', 0, 1_000_000], ['channel_wait', 2_000_000, 1_000_000], ['global_wait', 3_000_000, 1_000_000],
  ['advisory_lock_wait', 5_000_000, 2_000_000], ['message_insert', 7_000_000, 500_000],
  ['commit', 8_000_000, commitNs], ['writer_slot_hold', 4_000_000, 12_000_000], ['channel_slot_hold', 3_000_000, 13_000_000],
] });

test('phase percentiles join by key and measure lock acknowledgment to COMMIT acknowledgment', () => {
  const traces = [trace('warmup', 22_000_000), trace('b', 4_000_000), trace('a', 2_000_000)];
  const log = traces.map(({ key, ok, phases }) => JSON.stringify({ fields: { event: 'DIAGNOSTIC_515_SEND',
    client_message_id: key, worker_ok: ok, phases: JSON.stringify(phases) } })).join('\n');
  const phases = phaseDistributions('B', commits, tracesFromLogs(log));
  assert.equal(phases.advisory_lock_wait.p95, 2);
  assert.equal(phases.commit.p50, 2);
  assert.equal(phases.commit.p95, 4);
  assert.equal(phases.lock_to_commit.p95, 5);
  assert.throws(() => phaseDistributions('B', commits, traces.slice(0, 2)), /traces missing/);
  assert.throws(() => phaseDistributions('B', commits, [...traces, trace('a', 0)]), /duplicated/);
});

test('A1266 traces require extraction before the lock and indexing inside the slot', () => {
  const a = trace('a', 2_000_000);
  a.phases.push(['generation_check', 4_000_000, 100_000], ['d3r_index', 7_500_000, 250_000]);
  const a1266: Trace = { ...a, phases: [...a.phases, ['d3r_extract', 4_100_000, 500_000]] };
  const phases = phaseDistributions('A1266', [commits[0]], [a1266]);
  assert.equal(phases.lock_to_commit.p50, phaseDistributions('A', [commits[0]], [a]).lock_to_commit.p50);
  assert.equal(phases.lock_to_commit.p50, 3);
  assert.equal(phases.d3r_extract.p50, 0.5);
  assert.equal(phases.d3r_index.p50, 0.25);
  assert.throws(() => phaseDistributions('A1266', [commits[0]], [a]), /send trace/);
  a1266.phases.at(-1)![1] = 4_750_000;
  assert.throws(() => phaseDistributions('A1266', [commits[0]], [a1266]), /lock boundary/);
  a1266.phases.at(-1)![1] = 4_100_000;
  a1266.phases.at(-2)![1] = 6_999_999;
  assert.throws(() => phaseDistributions('A1266', [commits[0]], [a1266]), /lock boundary/);
});

test('statement deltas keep nested rows separate and recognize the #620 multiline INSERT', () => {
  const stat = { toplevel: true, queryid: '1', calls: 4, total_exec_time: 10, wal_bytes: 30, wal_records: 8, wal_fpi: 0,
    query: 'INSERT INTO messages (id) VALUES ($1)\n ON CONFLICT DO NOTHING RETURNING id' };
  const end = { ...stat, calls: 6, total_exec_time: 14, wal_bytes: 50, wal_records: 10, wal_fpi: 1 };
  const d3r = { ...stat, queryid: '2', calls: 2, query:
    'INSERT INTO message_search_terms SELECT m.id FROM messages m CROSS JOIN LATERAL public.fukulow_search_terms(m.body)' };
  const commit = { ...stat, queryid: '3', calls: 4, query: 'COMMIT' };
  const start = { statements: [stat], evictions: 0, reset: 'startup' };
  const stop = { ...start, statements: [end, d3r, commit, { ...stat, toplevel: false }] };
  const rows = statementDelta(start, stop);
  const summaries = statementSummary('A', rows, 2);
  const insert = summaries.find(s => s.family === 'message_insert')!;
  assert.equal(insert.meanExecMs, 2);
  assert.equal(insert.walBytesPerCommit, 10);
  assert.equal(summaries.filter(s => s.family === 'nested').length, 1);
  assert.throws(() => statementSummary('B', rows, 2), /pinned send path/);
  assert.throws(() => statementDelta(start, { ...stop, evictions: 1 }), /eviction/);
  assert.throws(() => statementDelta(start, { ...stop, reset: 'changed' }), /reset/);
  assert.throws(() => statementDelta(stop, start), /backwards/);
});

test('A1266 requires one top-level extraction and unnest insert per verified commit', () => {
  const stat = { toplevel: true, queryid: '1', calls: 2, total_exec_time: 10, wal_bytes: 30, wal_records: 8, wal_fpi: 0,
    query: 'INSERT INTO messages (id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id' };
  const extract = { ...stat, queryid: '2', query: 'SELECT ARRAY(SELECT public.fukulow_search_terms($1))' };
  const index = { ...stat, queryid: '3', query: 'INSERT INTO message_search_terms SELECT $1, term\n FROM unnest($5::text[]) AS terms(term)' };
  const commit = { ...stat, queryid: '4', query: 'COMMIT' };
  const rows = [stat, extract, index, commit, { ...extract, toplevel: false }];
  assert.deepEqual(statementSummary('A1266', rows, 2).map(row => row.family),
    ['message_insert', 'd3r_extract', 'd3r_index', 'commit', 'nested']);
  assert.throws(() => statementSummary('A1266', rows.filter(row => row !== extract), 2), /pinned send path/);
  assert.throws(() => statementSummary('A1266', rows.filter(row => row !== index), 2), /pinned send path/);
});

test('P1 compares each body against both baselines using verified throughput and lock-to-COMMIT', () => {
  const timings = { B: 2, A: 10, A1266: 4 };
  const windows = p1Bodies.flatMap((body, i) => arms.map(arm => {
    const ms = timings[arm] * (i + 1);
    const termRows = arm === 'B' ? 0 : 80 - i * 20;
    const rows = commits.map(row => ({ ...row, termRows }));
    if (arm === 'A1266') rows.push({ ...rows[1], key: 'c', id: 'c-message', seq: 28 });
    return { arm, body, actualRate: 100 / ms, verifiedCommits: rows.length, httpMs: distribution([ms, ms * 2]),
      appPhasesMs: { lock_to_commit: distribution([ms / 2, ms]), writer_slot_hold: distribution([100]),
        ...(arm !== 'B' && { d3r_index: distribution([ms / 4]) }),
        ...(arm === 'A1266' && { d3r_extract: distribution([ms / 3]) }) },
      terms: termSummary(arm, rows), runWal: { lsnBytesPerVerifiedCommit: 500 + i } };
  }));
  const { bodies } = p1Comparison(windows);
  assert.deepEqual(bodies.original.ratios, {
    A1266OverA: { writerSlotHoldMsP50: 0.4, httpMsP50: 0.4, httpMsP95: 0.4, verifiedSendsPerSecond: 2.5 },
    A1266OverB: { writerSlotHoldMsP50: 2, httpMsP50: 2, httpMsP95: 2, verifiedSendsPerSecond: 0.5 },
  });
  assert.deepEqual(bodies.control.arms.A1266, {
    httpMs: { p50: 8, p95: 16, p99: 16 }, writerSlotHoldMs: { p50: 4, p95: 8 },
    d3rExtractMsP50: 8 / 3, d3rIndexMsP50: 2, verifiedSendsPerSecond: 12.5, termsPerCommit: 60, walBytesPerCommit: 501,
  });
  assert.equal(bodies.control.arms.A.d3rExtractMsP50, null);
  assert.equal(bodies.control.arms.B.d3rIndexMsP50, null);
  assert.throws(() => p1Comparison(windows.slice(0, -1)), /Missing P1 summary/);
  windows.at(-1)!.terms.total--;
  assert.throws(() => p1Comparison(windows), /term rows per commit differ.*control/);
});

test('sampled PostgreSQL Message plans report trigger timing separately', () => {
  const plan = { 'Query Text': 'INSERT INTO messages VALUES ($1)', Triggers: [
    { 'Trigger Name': 'messages_created', Time: 0.02, Calls: 1 },
    { 'Trigger Name': 'messages_counts_inserted', Time: 0.12, Calls: 1 },
  ] };
  const log = ['fukulow', 'fukulow_app'].map(user => JSON.stringify({ user, timestamp: 'now',
    message: `duration: 0.95 ms  plan:\n${JSON.stringify(plan)}` })).join('\n');
  const summary = triggerSummary(messagePlans(log));
  assert.equal(summary.insertExecutorMs.samples, 1);
  assert.equal(summary.insertExecutorMs.p95, 0.95);
  assert.equal(summary.messagesCreatedMs.p95, 0.02);
  assert.equal(summary.messagesCountsInsertedMs.p95, 0.12);
  assert.equal(triggerSummary([]).messagesCreatedMs.p95, null);
});
