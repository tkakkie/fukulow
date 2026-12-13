import assert from 'node:assert/strict';
import test from 'node:test';
import { sets796 } from '../harness-core/frequency-layout.ts';
import { diskstats, pressure, procCpu } from './residual-linux.ts';
import { checkpointPhases, visibilityWork } from './residual-log.ts';
import { parsePgSample, sampleSql } from './residual-postgres.ts';
import type { ResidualSample } from './residual-sampler.ts';
import { phaseAt, signals, vmExposure } from './residual-signals.ts';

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
  const oldVacuum = {...sample.vacuum[0], relid: '42'};
  assert.throws(() => parsePgSample(JSON.stringify({...sample, vacuum: [oldVacuum]})), /unreadable vacuum progress/);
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

test('residual SQL builds vacuum rows with numeric relation IDs and block counts', () => {
  assert.match(sampleSql, /'vacuum',\s*\(SELECT coalesce\(jsonb_agg\(jsonb_build_object\(/);
  assert.match(sampleSql, /'relid',\s*v\.relid::bigint\b/);
  assert.match(sampleSql, /'heap_blks_scanned',\s*v\.heap_blks_scanned::bigint\b/);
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

test('checkpoint phases stay disjoint and inside the log window when elapsed time is short', () => {
  const start = Date.parse('2026-12-10T00:00:00Z');
  const end = start + 3700;
  const log = '2026-12-10 00:00:00.000 UTC [9] LOG:  checkpoint starting: wal\n' +
    '2026-12-10 00:00:03.700 UTC [9] LOG:  checkpoint complete: wrote 50 buffers; write=3.000 s, sync=1.000 s, total=4.100 s;';
  const phases = checkpointPhases(log, start, end);
  assert.deepEqual(phases, [{start, writeStart: start + 2, writeEnd: start + 2698,
    syncStart: start + 3002, syncEnd: end - 2, end}]);
  assert.equal(phaseAt(phases, start + 2800), 'boundary');
  assert.equal(phaseAt(phases, end - 1), 'boundary');
});

test('hardware throttle advances need two known readings of the same counter', () => {
  const start = Date.parse('2026-12-10T00:00:00Z');
  const psi = {some: 0, full: 0}, container = {swapBytes: 0, cpu: {nr_throttled: 0}, memory: {}};
  const sample = (offset: number, coreThrottles: number | null, packageThrottles: number | null): ResidualSample => {
    const at = start + offset * 1000;
    return {at, target: at, pg: {at, lsn: '0/FF', started: new Date(start).toISOString(),
      wal: {stats_reset: null}, checkpoint: {stats_reset: null}, io: [{stats_reset: null}],
      foreignMaintenance: false, vm: {all_visible: 0, all_frozen: 0}, vacuum: [], activity: []},
    linux: {devices: {'259:0': {name: 'nvme0n1', ops: 0, ticksMs: 0, inFlight: 0, queueMs: 0}},
      psi: {cpu: psi, io: psi, memory: psi}, runnable: 1,
      perCore: {[sets796.server[0]]: {counters: [], averageKHz: null, scalingKHz: null, coreThrottles, packageThrottles}},
      swap: {totalKiB: 0, freeKiB: 0}, db: container, app: container, k6: null}};
  };
  const baseline = Array.from({length: 60}, (_, i) => sample(i - 60, 7, 9));
  const arrivals = [sample(0, null, 9), sample(1, 7, null), sample(2, 7, 9), sample(3, 8, 9), sample(4, 8, 10)];
  const {measurements} = signals([...baseline, ...arrivals], start, [], 42);
  assert.deepEqual(measurements.slice(-arrivals.length).map(tick => tick.cpu), [false, false, false, true, true]);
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
