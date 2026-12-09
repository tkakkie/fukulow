import assert from 'node:assert/strict';
import test from 'node:test';
import { counterDelta, ioDeltas, lockLog } from './breakdown-pg.ts';
import { lockIntervals, sampledWaits } from './breakdown-waits.ts';
import { parseDbSample } from './diagnostic-evidence.ts';

test('WAL and IO deltas retain PG18 backend/object attribution and invalidate a reset', () => {
  const prior = { stats_reset: null, reads: 4, fsyncs: null };
  assert.deepEqual(counterDelta(prior, { ...prior, reads: 7 }), { reads: 3 });
  assert.equal(counterDelta(prior, { ...prior, stats_reset: 'reset' }), null);
  assert.equal(counterDelta(prior, { ...prior, reads: 3 }), null);
  const wal = { ...prior, backend_type: 'client backend', object: 'wal', context: 'normal' };
  const rel = { ...wal, object: 'relation' };
  assert.deepEqual(ioDeltas([rel, wal], [{ ...wal, reads: 5 }, rel]), [
    { backend: 'client backend', object: 'wal', context: 'normal', delta: { reads: 1 } },
    { backend: 'client backend', object: 'relation', context: 'normal', delta: { reads: 0 } },
  ]);
});

test('lock records preserve safe fields and report overlapping acquired waits once per interval', () => {
  const at = Date.parse('2026-12-09T00:00:02.000Z');
  const anchor = { at: at - 2000, line: 'earlier anchor' };
  const header = (ms: number, pid: number, user = 'fukulow_app') =>
    `${new Date(at + ms).toISOString()} 2026-12-09 00:00:02 UTC [${pid}] [${user}] [-2] LOG:  process ${pid}`;
  const log = [anchor.line, `${header(0, 12)} acquired ShareLock on transaction 813 after 1200 ms`,
    `${header(100, 13)} acquired ExclusiveLock on advisory lock [5,6,7] after 1250.5 ms`,
    `${header(120, 19)} still waiting for ShareLock on transaction 817 after 1000.1 ms`,
    `${header(200, 15, 'fukulow')} acquired ShareLock on transaction 821 after 1300 ms`,
    'STATEMENT: secret content'].join('\n');
  const result = lockLog(log, anchor, at - 1500, at + 500);
  assert.equal(result.events.length, 3);
  assert.equal(result.events[0].queryId, '-2');
  assert.doesNotMatch(JSON.stringify(result), /secret|transaction 813|5,6,7/);
  assert.deepEqual(lockIntervals(result, { start: at - 1500, end: at + 500 }),
    { acquired: 2, stillWaiting: 1, summedMs: 2450.5, unionMs: 1300, overlapMs: 1150.5 });
  assert.equal(lockIntervals(lockLog(log, undefined, at - 1500, at + 500), { start: at - 1500, end: at + 500 }), null);
});

test('wait estimates exclude scheduler gaps and retain COMMIT observations with no query ID', () => {
  const wait = (at: number) => parseDbSample(JSON.stringify({ at, waits: [
    { id: null, type: 'IO', event: 'WALSync', count: 2, commit: true },
    { id: '1', type: 'Lock', event: 'advisory', count: 1 },
    { id: '2', type: 'running', event: 'none', count: 1 },
  ] }));
  const schedule = [{ start: 0, end: 350, on: true }, { start: 350, end: 700, on: false },
    { start: 700, end: 1000, on: true }];
  const result = sampledWaits([0, 100, 200, 700, 800].map(wait), { start: 0, end: 760 }, schedule);
  assert.equal(result.coveredMs, 260);
  assert.deepEqual(result.rows, [
    { queryId: null, commit: true, type: 'IO', event: 'WALSync', observations: 8, estimatedBackendMs: 520 },
    { queryId: '1', commit: false, type: 'Lock', event: 'advisory', observations: 4, estimatedBackendMs: 260 },
  ]);
});
