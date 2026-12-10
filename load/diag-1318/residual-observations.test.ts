import assert from 'node:assert/strict';
import test from 'node:test';
import { diskstats, pressure, procCpu } from './residual-linux.ts';
import { checkpointPhases, visibilityWork } from './residual-log.ts';
import { parsePgSample } from './residual-postgres.ts';
import { phaseAt, vmExposure } from './residual-signals.ts';

test('Linux parsers retain per-device queue, PSI totals and per-core counters', () => {
  const devices = '259 0 nvme0n1 30 2 73 81 13 0 500 91 2 500 742 0 0 0 0\n259 1 nvme0n1p1 1 2 3 4 5 6 7 8 9 10 11';
  assert.deepEqual(diskstats(devices, ['259:0']), {'259:0': {name: 'nvme0n1', ops: 43, ticksMs: 172, inFlight: 2, queueMs: 742}});
  assert.throws(() => diskstats(devices, ['8:1']), /missing from diskstats/);
  assert.deepEqual(pressure('some avg10=0.01 avg60=0.00 avg300=0.00 total=352529\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=7'),
    {some: 352529, full: 7});
  assert.throws(() => pressure('some total=-1'), /invalid PSI/);
  assert.deepEqual(procCpu('cpu 2 4 6 8 0 0 0 0\ncpu0 1 2 3 4 0 0 0 0\nprocs_running 2'),
    {cpus: {0: [1, 2, 3, 4, 0, 0, 0, 0]}, runnable: 2});
});

test('PostgreSQL parser requires epochs, checkpointer activity and vacuum progress', () => {
  const started = '2026-12-10T00:00:00Z';
  const sample = {at: Date.parse(started), lsn: '0/FF', started, wal: {stats_reset: started},
    checkpoint: {stats_reset: started}, io: [{stats_reset: started}],
    foreignMaintenance: false, vm: {all_visible: 76, all_frozen: 12}, vacuum: [{pid: 17, relid: 42, phase: 'scanning heap', heap_blks_scanned: 25}],
    activity: [{pid: 11, backend_type: 'checkpointer', wait_event: 'CheckpointerMain', blockers: []}]};
  const pg = parsePgSample(JSON.stringify(sample));
  assert.deepEqual(pg, sample);
  assert.equal(parsePgSample(JSON.stringify({...sample, io: [{stats_reset: null}]})).io[0].stats_reset, null);
  assert.throws(() => parsePgSample(JSON.stringify({...sample, foreignMaintenance: true})), /anti-wraparound/);
  const next = {...pg, vm: {all_visible: 77, all_frozen: 12}, vacuum: [{...pg.vacuum[0], heap_blks_scanned: 26}]};
  assert.equal(vmExposure(pg, next, 42), true);
  assert.equal(vmExposure(pg, {...next, vm: pg.vm}, 42), null);
  assert.equal(vmExposure(pg, next, 43), null);
  assert.equal(vmExposure(pg, {...next, vm: pg.vm}, 43), false);
  assert.throws(() => parsePgSample(JSON.stringify({...sample, activity: []})), /activity/);
  assert.throws(() => parsePgSample(JSON.stringify({...sample, io: []})), /I\/O epochs/);
  assert.throws(() => parsePgSample(JSON.stringify({...sample, vm: {all_visible: 2, all_frozen: 3}})), /visibility-map/);
});

test('checkpoint parsing excludes timing boundaries and detects a still-running checkpoint', () => {
  const start = Date.parse('2026-12-10T00:00:00Z');
  const begin = '2026-12-10 00:00:00.000 UTC [9] LOG:  checkpoint starting: wal';
  const end = '2026-12-10 00:00:04.100 UTC [9] LOG:  checkpoint complete: wrote 50 buffers; write=3.000 s, sync=1.000 s, total=4.100 s;';
  const phases = checkpointPhases(begin + '\n' + end, start, start + 4100);
  assert.equal(phaseAt(phases, start + 50), 'boundary');
  assert.equal(phaseAt(phases, start + 1000), 'write');
  assert.equal(phaseAt(phases, start + 3500), 'sync');
  assert.equal(phaseAt(phases, start + 4100), false);
  assert.throws(() => checkpointPhases(begin, start, start + 4000), /still running/);
});

test('visibility-map parser retains relation-specific completed work with PID and interval', () => {
  const end = Date.parse('2026-12-10T00:00:04Z');
  const log = '2026-12-10 00:00:04.000 UTC [99] LOG:  automatic vacuum of table "d.public.message_search_terms": index scans: 0\n' +
    '\tvisibility map: 51 pages set all-visible, 2 pages set all-frozen (1 were all-visible)\n' +
    '\tsystem usage: elapsed: 3.15 s';
  assert.deepEqual(visibilityWork(log, 'd', end - 3200), [{pid: 99, start: end - 3150, end, allVisible: 51, allFrozen: 2}]);
  assert.deepEqual(visibilityWork(log, 'other', 0), []);
  assert.throws(() => visibilityWork(log.replace('visibility map:', 'missing:'), 'd', 0), /visibility-map summary/);
});
