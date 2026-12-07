import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSample } from './sample.ts';

const time = '2026-12-07T12:00:00Z';
const fields = ['reads', 'read_bytes', 'read_time', 'writes', 'write_bytes', 'write_time', 'writebacks',
  'writeback_time', 'extends', 'extend_bytes', 'extend_time', 'hits', 'evictions', 'reuses', 'fsyncs', 'fsync_time'];
const basic = () => ({
  lsn: '0/100', started: time, dbReset: null, wal: {wal_bytes: 2, wal_fpi: 0, stats_reset: time},
  checkpoints: {num_timed: 0, num_requested: 2, stats_reset: time}, messages: 0,
  term: {sample_at: Date.parse(time), n_tup_ins: 0, vacuum_count: 0, autovacuum_count: 0, analyze_count: 0, autoanalyze_count: 0, n_ins_since_vacuum: 0},
  io: ['client backend', 'autovacuum worker', 'checkpointer'].map(backend_type => ({
    backend_type, object: 'relation', context: 'normal', stats_reset: time, ...Object.fromEntries(fields.map(f => [f, 0])),
  })),
  catalog: {pages: 1, visible: 0, frozen: 0, tuples: 10}, vm: {all_visible: 0, all_frozen: 0}, bytes: 8192, block: 8192, progress: [],
});
const parse = (record: unknown, cpu = 0, io = '8:0 rbytes=0 wbytes=0') => parseSample(JSON.stringify(record), cpu, undefined, io, 0);

test('sampler fails closed on observable but unreadable counters', () => {
  const status = basic();
  assert.equal(parse(status).counters.fpi, 0);
  assert.equal(parse(status).visibility.pages, 1);
  assert.equal(parse(status).at, Date.parse(time));
  assert.throws(() => parse({...status, term: {...status.term, sample_at: null}}), /term sample timestamp/);
  assert.throws(() => parse({...status, wal: {...status.wal, wal_bytes: null}}), /wal_bytes/);
  assert.throws(() => parse({...status, io: status.io.slice(1)}), /missing pg_stat_io/);
  assert.throws(() => parse({...status, io: status.io.map(row => ({...row, read_time: undefined}))}), /read_time/);
  assert.throws(() => parse({...status, catalog: {...status.catalog, tuples: NaN}}), /reltuples/);
  assert.throws(() => parse(status, NaN), /usage_usec/);
  assert.throws(() => parse(status, 1, ''), /io.stat/);
});
