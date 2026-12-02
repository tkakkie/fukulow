import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseProcStat } from '../../harness-core/thermal.ts';
import type { Stack } from '../../slice5/stack.ts';
import { dbOptions } from './database.ts';
import { repeatDbOptions, verifyRepeatSettings, ioSnapshot, checkIoResets } from './p2-db.ts';
import { checkCommitLogging, commitLog, verifyCommitLog } from './p2-db-log.ts';
import { diskDeltas, ioWait, parseDiskstats, parseSchedstat } from './p2-proc.ts';
import { schedDeltas } from './p2-schedstat.ts';
import { parseWaitSample, waitSummary } from './p2-waits.ts';
import { commitShape } from './p2-commit-shape.ts';
import type { Trace } from './summary.ts';

test('Stage 1 uses one database instrument configuration and checks the effective settings', () => {
  const expected = {
    log_min_duration_statement: '2ms', track_wal_io_timing: 'on', track_io_timing: 'on', log_lock_waits: 'on',
    deadlock_timeout: '5ms', log_parameter_max_length: '0',
  };
  assert.deepEqual(repeatDbOptions, Object.entries(expected).flatMap(([key, value]) => ['-c', `${key}=${value}`]));
  assert.ok(!dbOptions.some(option => option.startsWith('deadlock_timeout=')));
  const applied = { ...expected, fsync: 'on', track_activities: 'on' };
  assert.doesNotThrow(() => verifyRepeatSettings(applied));
  assert.throws(() => verifyRepeatSettings({ ...applied, deadlock_timeout: '1s' }), /did not apply/);
  assert.throws(() => verifyRepeatSettings({ ...applied, track_wal_io_timing: 'off' }), /did not apply/);
});

test('additional statistics snapshots reject a pg_stat_io or pg_stat_wal reset', () => {
  const stats = { at: '2026-12-02', io: [{ object: 'wal', backend_type: 'client backend', context: 'normal',
    stats_reset: 'before' }], wal: { stats_reset: 'before' } };
  const before = ioSnapshot({ sql: () => JSON.stringify(stats) });
  assert.doesNotThrow(() => checkIoResets(before, structuredClone(before)));
  assert.throws(() => checkIoResets(before, { ...before, io: [{ ...before.io[0], stats_reset: 'after' }] }), /reset/);
  assert.throws(() => checkIoResets(before, { ...before, wal: { stats_reset: 'after' } }), /reset/);
});

test('diskstats reports operation deltas, in-flight gauge, flushes, and unsupported or reset counters', () => {
  const begin = parseDiskstats('8 0 sda 10 0 0 0 20 0 0 0 3 40 55 0 0 0 0 9 1\n8 1 sda1 1 0 0 0 3 0 0 0 1 7 8');
  const end = parseDiskstats('8 0 sda 11 0 0 0 24 0 0 0 1 70 95 0 0 0 0 11 7\n8 1 sda1 0 0 0 0 5 0 0 0 0 17 18\ninvalid');
  const delta = diskDeltas(begin, end);
  assert.deepEqual(delta['8:0'], { name: 'sda', reads: 1, writes: 4, inFlight: 1, ioMs: 30, weightedIoMs: 40,
    discards: 0, flushes: 2, flushMs: 6 });
  assert.equal(delta['8:1'].flushes, null);
  assert.equal(delta['8:1'].reads, null);
});

test('server CPU iowait uses only selected CPUs and detects invalid ticks', () => {
  const begin = parseProcStat('cpu0 2 0 0 4 1 0 0 0\ncpu2 1 0 0 6 2 0 0 0');
  const end = parseProcStat('cpu0 2 0 0 4 9 0 0 0\ncpu2 2 0 0 12 5 0 0 0');
  assert.deepEqual(ioWait(begin, end, [2]), { waitTicks: 3, totalTicks: 10, percent: 30 });
  assert.equal(ioWait(end, begin, [2]), null);
  assert.equal(ioWait(begin, end, [1]), null);
  assert.deepEqual(parseSchedstat(' 1000 500 3\n'), { runtimeNs: 1000, runDelayNs: 500, slices: 3 });
  assert.throws(() => parseSchedstat('1000 -5 3'), /Malformed/);
});

test('schedstat rejects an empty thread group and accepts active counters with sched_schedstats off', () => {
  const task = { tid: 11, containerTid: 1, comm: 'task', ...parseSchedstat('0 0 0') };
  const empty = { '11/1': task };
  const active = { '11/1': { ...task, ...parseSchedstat('1000 0 3') } };
  const before = { at: 'before', schedSchedstats: '0', app: empty, postgres: empty };
  assert.throws(() => schedDeltas(before, before), /app has no CPU runtime or slice progress/);
  assert.throws(() => schedDeltas(before, { ...before, app: active }), /postgres has no CPU runtime or slice progress/);
  const after = { ...before, at: 'after', app: active, postgres: active };
  assert.deepEqual(schedDeltas(before, after).app.surviving, [
    { id: '11/1', hostTid: 11, containerTid: 1, comm: 'task', runtimeNs: 1000, runDelayNs: 0, slices: 3 },
  ]);
});

test('companion samples count IO:WalSync and Lock waits independently', () => {
  const backends = [
    { pid: 1, commit: true, queryStart: 't', backendXid: '1', type: 'IO', event: 'WalSync' },
    { pid: 2, commit: false, queryStart: 't', backendXid: null, type: 'Lock', event: 'advisory' },
  ];
  const samples = [parseWaitSample(JSON.stringify({ at: 100, backends })), parseWaitSample('{"at":111,"backends":[]}')];
  assert.deepEqual(waitSummary(samples), { periodMs: 10, samples: 2, spanMs: 11, samplesPerSecond: 1000 / 11,
    meanGapMs: 11, p50GapMs: 11, p95GapMs: 11, p99GapMs: 11, maxGapMs: 11, skippedTicks: 0, events: {
    'COMMIT/IO:WalSync': 1, 'other active statement/Lock:advisory': 1,
  }, commitWithXid: { 'IO:WalSync': 1 } });
  assert.throws(() => parseWaitSample('{"at":100,"backends":[{"pid":-3}]}'), /Malformed/);
});

test('wait interval statistics use nearest ranks and preserve small series', () => {
  const sample = (at: number) => ({ at, backends: [] });
  let at = 100;
  const series = [sample(at), ...Array.from({ length: 20 }, (_, i) => sample(at += 20 - i))];
  assert.deepEqual(waitSummary(series, 3), {
    periodMs: 10, samples: 21, spanMs: 210, samplesPerSecond: 20_000 / 210,
    meanGapMs: 10.5, p50GapMs: 10, p95GapMs: 19, p99GapMs: 20, maxGapMs: 20, skippedTicks: 3,
    events: {}, commitWithXid: {},
  });
  for (const samples of [[], [sample(100)]]) {
    assert.deepEqual(waitSummary(samples), {
      periodMs: 10, samples: samples.length, spanMs: 0, samplesPerSecond: null,
      meanGapMs: null, p50GapMs: null, p95GapMs: null, p99GapMs: null, maxGapMs: 0, skippedTicks: 0,
      events: {}, commitWithXid: {},
    });
  }
  assert.equal(waitSummary([sample(100), sample(100)]).samplesPerSecond, null);
});

test('rehearsal requires the matched COMMIT log to account for a timed WAL sync', () => {
  const entry = { timestamp: 't', pid: 11, application_name: '515_commit_logging_check', user: 'fukulow' };
  const log = (message: string) => JSON.stringify({ ...entry, message });
  const stats = { pid: 11, fsyncs: 1, fsyncMs: 0.5, sleepMs: 10 };
  assert.equal(verifyCommitLog(log('duration: 10.701 ms  statement: COMMIT;'), stats).loggedCommit.ms, 10.701);
  for (const record of ['', log('duration: 10.001 ms  statement: COMMIT;'), log('duration: 10.701 ms  statement: INSERT')])
    assert.throws(() => verifyCommitLog(record, stats), /COMMIT logging check failed/);
  assert.throws(() => verifyCommitLog(log('duration: 10.701 ms  statement: COMMIT;'), { ...stats, fsyncs: 0 }), /timed WAL fsync/);
  assert.equal(commitLog(log('process 11 still waiting for ExclusiveLock on advisory lock after 5.002 ms'), { user: 'fukulow' }).lockWaits.length, 1);
  assert.equal(commitLog(log('duration: 12.301 ms  statement: COMMIT;'), { user: 'fukulow_app' }).commits.length, 0);
});

test('the rehearsal COMMIT check suppresses psql command tags from its multi-statement script', async () => {
  const stats = { pid: 11, fsyncs: 1, fsyncMs: 0.5, sleepMs: 10 };
  const row = JSON.stringify(stats);
  const commit = { timestamp: 't', pid: 11, application_name: '515_commit_logging_check',
    message: 'duration: 10.701 ms  statement: COMMIT;' };
  let marker: string | undefined, dropped = false;
  const stack = { sql(query: string) {
    if (query.startsWith('CREATE TABLE')) return 'CREATE TABLE\nCREATE FUNCTION\nCREATE TRIGGER';
    if (query.includes('pg_current_logfile')) return '{"file":"log/postgres.json","size":10}';
    if (query.includes('pg_stat_get_backend_io'))
      return query.startsWith('\\set QUIET on\n') ? row : `SET\nSET\nBEGIN\nINSERT 0 1\nCOMMIT\nDO\n${row}`;
    if (query.startsWith('DO')) {
      marker = /RAISE LOG '([^']+)'/.exec(query)?.[1];
      assert.ok(marker);
      return 'DO';
    }
    if (query.startsWith('SELECT pg_read_file')) return `${JSON.stringify(commit)}\n${JSON.stringify({ message: marker })}`;
    if (query.startsWith('DROP TABLE')) { dropped = true; return 'DROP TABLE\nDROP FUNCTION'; }
    return assert.fail(`Unexpected SQL: ${query}`);
  } } as Stack;
  assert.deepEqual(await checkCommitLogging(stack), { ...stats, loggedCommit: { at: 't', pid: 11, ms: 10.701 } });
  assert.equal(dropped, true);
});

test('idle gap and Channel queue groups report the share of app COMMITs at or above 3 ms', () => {
  const trace = (key: string, elapsed: string, durationMs: number, waitMs: number): Trace => ({
    key, ok: true, timestamp: `2026-12-02T00:00:00.${elapsed}Z`,
    phases: [['channel_wait', 0, waitMs * 1e6], ['channel_slot_hold', waitMs * 1e6, (durationMs + 2) * 1e6],
      ['commit', (waitMs + 1) * 1e6, durationMs * 1e6]],
  });
  const traces = [trace('a', '010', 6, 0), trace('b', '013', 1, 5), trace('c', '030', 4, 0)];
  const result = commitShape(traces.map(({ key }, seq) => ({ key, id: key, seq, termRows: 0 })), traces);
  assert.equal(result.queue.queued.slowShare, 0);
  assert.equal(result.queue.nonQueued.slowShare, 1);
  assert.equal(result.idleGap.find(bin => bin.bin === '≥8 ms')?.slowShare, 1);
  assert.equal(result.idleGap.find(bin => bin.bin === '≥8 ms')?.shareOfSlowCommits, 0.5);
});
