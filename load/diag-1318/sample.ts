import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { usage } from '../diag-621/c3-observer.ts';
import { cgroupIo, count, type Sample } from './counters.ts';

const ioCounters = ['reads', 'read_bytes', 'read_time', 'writes', 'write_bytes', 'write_time', 'writebacks',
  'writeback_time', 'extends', 'extend_bytes', 'extend_time', 'hits', 'evictions', 'reuses', 'fsyncs', 'fsync_time'];
const ioKeys = ['backend_type', 'object', 'context'];
export const sampleSql = `SELECT jsonb_build_object(
  'lsn', pg_current_wal_insert_lsn(),
  'started', pg_postmaster_start_time(), 'dbReset', (SELECT stats_reset FROM pg_stat_database WHERE datname=current_database()),
  'wal', (SELECT to_jsonb(w) FROM pg_stat_wal w),
  'io', (SELECT jsonb_agg(to_jsonb(i)) FROM pg_stat_io i),
  'checkpoints', (SELECT to_jsonb(c) FROM pg_stat_checkpointer c),
  'term', (SELECT to_jsonb(t) || jsonb_build_object('sample_at', floor(extract(epoch FROM clock_timestamp()) * 1000))
      FROM pg_stat_user_tables t WHERE relid='public.message_search_terms'::regclass),
  'messages', (SELECT n_tup_ins FROM pg_stat_user_tables WHERE relid='public.messages'::regclass),
  'catalog', (SELECT jsonb_build_object('pages',relpages,'visible',relallvisible,'frozen',relallfrozen,'tuples',reltuples)
      FROM pg_class WHERE oid='public.message_search_terms'::regclass),
  'vm', (SELECT to_jsonb(v) FROM pg_visibility_map_summary('public.message_search_terms') v),
  'bytes', pg_relation_size('public.message_search_terms'),
  'block', current_setting('block_size')::int,
  'progress', (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]') FROM pg_stat_progress_vacuum p));`;

function reset(value: unknown, key: string, nullable = false) {
  if (nullable && value === null) return 'never reset';
  assert.ok(typeof value === 'string' && Number.isFinite(Date.parse(value)), `unreadable ${key} reset`);
  return value;
}

export function parseSample(raw: string, cpu: number, appCpu: number | undefined, io: string, target: number): Sample {
  const s = JSON.parse(raw);
  assert.match(s.lsn, /^[A-F\d]+\/[A-F\d]+$/i, 'unreadable LSN');
  const resets: Sample['resets'] = {db: reset(s.dbReset, 'db', true), started: reset(s.started, 'postmaster'),
    wal: reset(s.wal.stats_reset, 'wal'), checkpoint: reset(s.checkpoints.stats_reset, 'checkpoint')};
  const pgIo: Sample['pgIo'] = {};
  assert.ok(Array.isArray(s.io) && s.io.length, 'unreadable pg_stat_io');
  const backends = new Set<string>();
  for (const row of s.io) {
    assert.ok(ioKeys.every(key => typeof row[key] === 'string' && row[key]), 'unreadable pg_stat_io identity');
    const name = ioKeys.map(key => row[key]).join('/');
    assert.ok(!Object.hasOwn(resets, name), 'duplicate pg_stat_io identity');
    resets[name] = reset(row.stats_reset, name);
    backends.add(row.backend_type);
    for (const key of ioCounters) {
      const value = row[key];
      assert.ok(value === null || (Number.isFinite(value) && value >= 0), `unreadable pg_stat_io ${name}/${key}`);
      pgIo[`${name}/${key}`] = value;
    }
  }
  for (const backend of ['client backend', 'autovacuum worker', 'checkpointer'])
    assert.ok(backends.has(backend), `missing pg_stat_io backend ${backend}`);
  const counters = {...cgroupIo(io), cpu: count(cpu, 'DB usage_usec'),
    ...(appCpu === undefined ? {} : {appCpu: count(appCpu, 'app usage_usec')}),
    wal: count(s.wal.wal_bytes, 'wal_bytes'), fpi: count(s.wal.wal_fpi, 'wal_fpi'),
    checkpointTimed: count(s.checkpoints.num_timed, 'timed checkpoints'),
    checkpointRequested: count(s.checkpoints.num_requested, 'requested checkpoints'),
    terms: count(s.term.n_tup_ins, 'term inserts'), messages: count(s.messages, 'message inserts'),
    vacuum: count(s.term.vacuum_count, 'vacuum_count'), autovacuum: count(s.term.autovacuum_count, 'autovacuum_count'),
    analyze: count(s.term.analyze_count, 'analyze_count'), autoanalyze: count(s.term.autoanalyze_count, 'autoanalyze_count')};
  const visibility = {pages: count(s.bytes / count(s.block, 'block size'), 'heap pages'), visible: count(s.vm.all_visible, 'VM visible'),
    frozen: count(s.vm.all_frozen, 'VM frozen')};
  const {tuples} = s.catalog;
  assert.ok(Number.isFinite(tuples) && tuples > 0, 'unreadable reltuples');
  const catalog = {pages: count(s.catalog.pages, 'relpages'), visible: count(s.catalog.visible, 'relallvisible'),
    frozen: count(s.catalog.frozen, 'relallfrozen'), tuples, sinceVacuum: count(s.term.n_ins_since_vacuum, 'inserts since vacuum')};
  assert.ok(visibility.frozen <= visibility.visible && visibility.visible <= visibility.pages &&
    catalog.frozen <= catalog.visible && catalog.visible <= catalog.pages && catalog.pages > 0, 'invalid visibility counters');
  assert.ok(Array.isArray(s.progress), 'unreadable vacuum progress');
  return {target, at: count(s.term.sample_at, 'term sample timestamp'), lsn: s.lsn, resets, counters, pgIo, visibility, catalog, progress: s.progress};
}

export function readSample(sql: (text: string) => string, cpuFile: string, target: number, appCpuFile?: string, read = readFileSync) {
  const start = performance.now();
  const raw = sql(sampleSql);
  const dockerExecMs = performance.now() - start;
  return {...parseSample(raw, usage(cpuFile), appCpuFile === undefined ? undefined : usage(appCpuFile),
    read(cpuFile.replace(/cpu\.stat$/, 'io.stat'), 'utf8'), target), dockerExecMs};
}
