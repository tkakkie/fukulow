import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Statement } from '../../diag-621/validity.ts';
import { checkClient, type ClientResult } from './client.ts';
import { requireCleanWindow, verifiedTermBytes } from './rust-validity.ts';
import { phaseDistributions, statementSummary, verifyCommits, type Trace } from './summary.ts';

const key = '12345678-1234-1234-1234-123456789000';
const id = '12345678-1234-1234-1234-123456789001';
const row = { key, id, seq: 5002, termRows: 2, matchesTermBytes: true, termHex: ['6162', '6263'] };
const trace: Trace = { key, ok: true, phases: [
  ['preflight', 0, 1e6], ['channel_wait', 1e6, 1e6], ['channel_slot_hold', 2e6, 28e6],
  ['preparation_wait', 2e6, 2e6], ['preparation', 4e6, 6e6], ['normalization', 4e6, 2e6], ['gram_dedup', 6e6, 3e6],
  ['global_wait', 11e6, 1e6], ['writer_slot_hold', 12e6, 17e6], ['advisory_lock_wait', 14e6, 1e6],
  ['message_insert', 16e6, 1e6], ['term_insert', 17e6, 2e6], ['commit', 24e6, 4e6],
] };

test('paired phase distributions distinguish permit hold from lock-to-COMMIT', () => {
  const rust = phaseDistributions('R', [row], [trace]);
  assert.deepEqual([rust.preparation_wait.p50, rust.preparation.p50, rust.normalization.p50, rust.gram_dedup.p50], [2, 6, 2, 3]);
  assert.deepEqual([rust.writer_slot_hold.p50, rust.lock_to_commit.p95, rust.commit.p99], [17, 13, 4]);
  const sql: Trace = { ...trace, phases: trace.phases.filter(([name]) =>
    !['preparation_wait', 'preparation', 'normalization', 'gram_dedup'].includes(name)) };
  sql.phases.push(['preparation', 12e6, 2e6]);
  assert.equal(phaseDistributions('S', [row], [sql]).preparation.p99, 2);
  assert.throws(() => phaseDistributions('S', [row], [{ ...sql,
    phases: [...sql.phases.slice(0, -1), ['preparation', 13e6, 2e6]] }]), /expected permit or lock boundary/);
});

test('phase validation rejects missing, duplicate, failed, malformed and misplaced traces', () => {
  assert.throws(() => phaseDistributions('R', [row], []), /missing/i);
  assert.throws(() => phaseDistributions('R', [row], [trace, trace]), /duplicated/);
  assert.throws(() => phaseDistributions('R', [row], [{ ...trace, ok: false }]), /unsuccessful/);
  assert.throws(() => phaseDistributions('R', [row], [{ ...trace, phases: trace.phases.slice(1) }]), /trace/);
  assert.throws(() => phaseDistributions('R', [row], [{ ...trace, phases: trace.phases.with(4, ['preparation', 4e6, -1]) }]), /Malformed/);
  assert.throws(() => phaseDistributions('R', [row], [{ ...trace,
    phases: trace.phases.with(7, ['global_wait', 9e6, 3e6]) }]), /expected permit or lock boundary/);
  assert.throws(() => phaseDistributions('R', [row], [{ ...trace,
    phases: trace.phases.with(11, ['term_insert', 14e6, 2e6]) }]), /expected permit or lock boundary/);
});

test('a window needs successful HTTP responses, zero drops and matching committed Messages', () => {
  const attempt = { key, id, iteration: 0, status: 201, responseKey: key, startedMs: 0, elapsedMs: 2 };
  const sample: ClientResult = { iterations: 1, dropped: 0, attempts: [attempt] };
  checkClient(sample);
  verifyCommits(sample.attempts, [row], 5001);
  assert.throws(() => checkClient({ ...sample, dropped: 1 }), /dropped 1/);
  assert.throws(() => checkClient({ ...sample, attempts: [{ ...attempt, status: 200 }] }), /failed/);
  assert.throws(() => verifyCommits(sample.attempts, [], 5001), /counts differ/);
  assert.throws(() => verifyCommits(sample.attempts, [{ ...row, id: key }], 5001), /id, sequence/);
  assert.throws(() => verifyCommits(sample.attempts, [{ ...row, seq: 5003 }], 5001), /id, sequence/);
});

test('every indexed commit must have the exact reference bytes in the same window', () => {
  const next = { ...row, termHex: null, seq: 5003 };
  assert.deepEqual(verifiedTermBytes('S', [row, next]), row.termHex);
  assert.throws(() => verifiedTermBytes('R', [row, { ...next, matchesTermBytes: false }]), /bytes or cardinality/);
  assert.throws(() => verifiedTermBytes('R', [row, { ...next, termRows: 3 }]), /bytes or cardinality/);
  assert.throws(() => verifiedTermBytes('R', [{ ...row, termHex: ['6162', '6162'] }]), /bytes or cardinality/);
  assert.throws(() => verifiedTermBytes('R', [{ ...row, termHex: null }]), /bytes or cardinality/);
});

test('checkpoint, autovacuum, watched autoanalyze and stats resets invalidate the sample', () => {
  const clean = { lsnBytes: 400, checkpointsInside: 0, autovacuumInside: [], autovacuumAllTables: 0,
    pgStatWal: { records: 0, fpi: 0, bytes: 0 }, relationBytesDelta: 0, statsReset: false };
  requireCleanWindow(clean, 'never', 'never');
  assert.throws(() => requireCleanWindow({ ...clean, checkpointsInside: 1 }, 'never', 'never'), /Checkpoint/);
  assert.throws(() => requireCleanWindow({ ...clean, autovacuumAllTables: 1 }, 'never', 'never'), /Autovacuum/);
  assert.throws(() => requireCleanWindow({ ...clean, autovacuumInside: ['public.message_search_terms'] }, 'never', 'never'), /watched autoanalyze/);
  assert.throws(() => requireCleanWindow({ ...clean, statsReset: true }, 'never', 'never'), /statistics reset/);
  assert.throws(() => requireCleanWindow(clean, 'never', 'new reset'), /statistics reset/);
  assert.throws(() => requireCleanWindow(clean, '', ''), /unavailable/);
});

test('statement evidence requires SQL extraction only for S and a term INSERT for both S and R', () => {
  const sample = (query: string): Statement => ({ query, queryid: query, toplevel: true, calls: 1, total_exec_time: 1,
    wal_records: 1, wal_fpi: 0, wal_bytes: '12' });
  const base = ['INSERT INTO messages VALUES ($1) ON CONFLICT DO NOTHING RETURNING id', 'COMMIT'].map(sample);
  const extract = sample('SELECT ARRAY(SELECT public.fukulow_search_terms($1))');
  const insert = sample('INSERT INTO message_search_terms SELECT $1, $2, term FROM unnest($3::text[]) AS terms(term)');
  assert.deepEqual(statementSummary('S', [...base, extract, insert], 1).map(s => s.family),
    ['message_insert', 'commit', 'sql_extraction', 'term_insert']);
  assert.equal(statementSummary('R', [...base, insert], 1).at(-1)?.walBytesPerCommit, 12);
  assert.throws(() => statementSummary('S', [...base, insert], 1), /Statement call counts/);
  assert.throws(() => statementSummary('R', [...base, extract, insert], 1), /Statement call counts/);
  assert.throws(() => statementSummary('R', base, 1), /Statement call counts/);
});
