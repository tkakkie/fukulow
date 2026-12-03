import assert from 'node:assert/strict';
import { lsnBytes } from '../d3r-churn/sampler.ts';
import type { Sql } from '../d3r/engine.ts';

export const tables = ['messages', 'message_search_terms'] as const;
const tableStats = `SELECT jsonb_object_agg(s.relname, jsonb_build_object(
  'n_tup_ins', s.n_tup_ins, 'n_tup_upd', s.n_tup_upd, 'n_tup_del', s.n_tup_del,
  'n_tup_hot_upd', s.n_tup_hot_upd, 'n_dead_tup', s.n_dead_tup, 'autovacuum_count', s.autovacuum_count,
  'last_autovacuum', s.last_autovacuum, 'total_autovacuum_time', s.total_autovacuum_time))
  FROM pg_stat_user_tables s WHERE s.schemaname = 'public' AND s.relname IN ('messages', 'message_search_terms')`;
const vacuumProgress = `SELECT coalesce(jsonb_agg(jsonb_build_object(
  'pid', v.pid, 'schemaname', n.nspname, 'relname', c.relname, 'phase', v.phase,
  'heap_blks_scanned', v.heap_blks_scanned, 'heap_blks_total', v.heap_blks_total,
  'backend_type', a.backend_type, 'query_start', a.query_start) ORDER BY v.pid), '[]')
  FROM pg_stat_progress_vacuum v JOIN pg_class c ON c.oid = v.relid
  JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_stat_activity a ON a.pid = v.pid
  WHERE v.datname = current_database()`;
const ioWrites = `SELECT jsonb_agg(to_jsonb(i) ORDER BY backend_type, object, context)
  FROM (SELECT backend_type, object, context, writes, write_bytes, write_time, stats_reset FROM pg_stat_io) i`;

type Table = Record<'n_tup_ins' | 'n_tup_upd' | 'n_tup_del' | 'n_tup_hot_upd' | 'n_dead_tup' |
  'autovacuum_count' | 'total_autovacuum_time', number> & {last_autovacuum: string | null};
type VacuumProgress = {pid: number; schemaname: string; relname: string; phase: string;
  heap_blks_scanned: number; heap_blks_total: number; backend_type: string | null; query_start: string | null};
type Writes = {backend_type: string; object: string; context: string; writes: number | null;
  write_bytes: number | null; write_time: number | null; stats_reset: string};
export type Wal = Record<'wal_records' | 'wal_fpi' | 'wal_bytes' | 'wal_buffers_full', number>;
export type Reading = {
  at: string; lsn: string; blockSize: number; dbStatsReset: string | null;
  wal: Wal & {stats_reset: string};
  checkpointer: Record<'num_timed' | 'num_requested' | 'num_done' | 'buffers_written', number> & {stats_reset: string};
  redoLsn: string; checkpointerWait: string | null;
  tables: Record<typeof tables[number], Table>; vacuum: VacuumProgress[]; io: Writes[] | null;
};
export type Sample = Reading & {boundary: 'before' | 'periodic' | 'opsEnd' | 'after'; elapsedMs: number; walLsnBytes: number};

export async function sampler(sql: Sql) {
  const hasIo = await sql("SELECT to_regclass('pg_catalog.pg_stat_io') IS NOT NULL;") === 't';
  return async (): Promise<Reading> => JSON.parse(await sql(`SELECT jsonb_build_object(
    'at', clock_timestamp(), 'lsn', pg_current_wal_lsn(), 'blockSize', current_setting('block_size')::integer,
    'dbStatsReset', (SELECT stats_reset FROM pg_stat_database WHERE datname = current_database()),
    'wal', (SELECT to_jsonb(w) FROM pg_stat_wal w),
    'checkpointer', (SELECT to_jsonb(c) FROM pg_stat_checkpointer c),
    'redoLsn', (pg_control_checkpoint()).redo_lsn,
    'checkpointerWait', (SELECT wait_event FROM pg_stat_activity WHERE backend_type = 'checkpointer'),
    'tables', (${tableStats}), 'vacuum', (${vacuumProgress}), 'io', ${hasIo ? `(${ioWrites})` : 'NULL'});`));
}

export function walLsnDelta(before: Reading, after: Reading) {
  const bytes = Number(lsnBytes(after.lsn) - lsnBytes(before.lsn));
  assert.ok(Number.isSafeInteger(bytes) && bytes >= 0, 'WAL LSN moved backwards or exceeded the safe integer range');
  return bytes;
}
