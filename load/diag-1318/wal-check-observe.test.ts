import assert from 'node:assert/strict';
import test from 'node:test';
import { checkpointLog } from './wal-check-log.ts';
import { observationDelta, parseObservation } from './wal-check-observe.ts';

const epoch = Date.parse('2026-12-08T09:28:00Z');
const line = (ms: number, event: string) =>
  new Date(epoch + ms).toISOString().replace('T', ' ').replace('Z', ' UTC') + ' [123] LOG:  checkpoint ' + event;

test('checkpoint log captures a checkpoint still running at the end even if it completes in grace', () => {
  const begin = line(-1000, 'starting: immediate force wait'), opened = line(-500, 'complete: wrote 12 buffers');
  const started = line(12, 'starting: wal'), finished = line(100, 'complete: wrote 42 buffers');
  const log = [begin, opened, started, finished].join('\n');
  assert.deepEqual(checkpointLog(log, epoch, epoch + 99, epoch + 101), {
    lines: [started], runningAtEnd: {at: epoch + 12, pid: '123', line: started},
  });
  assert.deepEqual(checkpointLog(log, epoch, epoch + 100, epoch + 101), {lines: [started, finished], runningAtEnd: null});
  assert.throws(() => checkpointLog([begin, opened, finished].join('\n'), epoch, epoch + 99, epoch + 101), /without its start/);
  assert.throws(() => checkpointLog([started, finished].join('\n'), epoch, epoch + 100, epoch + 100), /missing opening/);
});

test('the WAL sampler keeps real waits and rejects reset counters or unexpected maintenance', () => {
  const stamp = new Date(epoch).toISOString();
  const waits = [
    {backend_type: 'checkpointer', wait_event_type: 'Timeout', wait_event: 'CheckpointWriteDelay', backends: 1},
    {backend_type: 'client backend', wait_event_type: null, wait_event: null, backends: 4},
  ];
  const raw = {at: epoch, lsn: 'B/5C298CF8', started: stamp, dbReset: null, walReset: stamp,
    checkpointReset: stamp, walBytes: 100, fpi: 7, requested: 5, timed: 0, messages: 2, autovacuums: 1, vacuumWorkers: [], waits};
  const parse = (row = raw, bytes = 50) => parseObservation(JSON.stringify(row), '8:0 rbytes=2 wbytes=' + bytes, epoch);
  const before = parse(), after = parse({...raw, at: epoch + 1000, fpi: 9, walBytes: 120, requested: 6, messages: 4}, 550);
  assert.deepEqual(after.waits, waits);
  assert.deepEqual(observationDelta(before, after),
    {walBytes: 20, fpi: 2, requested: 1, timed: 0, messages: 2, autovacuums: 0, diskWriteBytes: 500});
  assert.throws(() => observationDelta(before, parse({...raw, walReset: new Date(epoch + 1000).toISOString()})), /statistics reset/);
  assert.throws(() => observationDelta(before, parse({...raw, fpi: 0})), /invalid full-page images delta/);
  assert.throws(() => parse({...raw, waits: []}), /unreadable wait events/);
  for (const query of ['autovacuum: VACUUM pg_catalog.pg_class', 'autovacuum: VACUUM public.messages (to prevent wraparound)']) {
    assert.throws(() => parseObservation(JSON.stringify({...raw, vacuumWorkers: [query]}), '8:0 rbytes=2 wbytes=50', epoch),
      /catalog or anti-wraparound/);
  }
});
