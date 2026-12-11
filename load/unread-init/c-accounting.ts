import { cLimits } from './c-limits.ts';
import type { Session } from './database.ts';
import { scopedBegin, org } from './sql.ts';

export const positionTables = ['channel_read_positions', 'topic_read_positions', 'unread_snapshots',
  'unread_snapshot_totals', 'unread_snapshot_own'];
export const allTableStats = `SELECT jsonb_object_agg(relname,jsonb_build_object(
  'insert',n_tup_ins,'update',n_tup_upd,'delete',n_tup_del))
  FROM pg_stat_user_tables WHERE schemaname='public';`;
export type RowStats = Record<string, { insert: number; update: number; delete: number }>;
export const positionChanges = (stats: RowStats) => positionTables.reduce((sum, name) =>
  sum + Object.values(stats[name]).reduce((a, b) => a + b, 0), 0);

type Wal = { bytes: number; fpi: number; records: number };
export function requireWriterWal(wal: Wal | undefined, label: string, changed = true) {
  if (!wal || ![wal.bytes, wal.fpi, wal.records].every(n => Number.isSafeInteger(n) && n >= 0) ||
      changed && (wal.bytes <= 0 || wal.records <= 0)) throw new Error(`missing or invalid ${label} writer WAL evidence`);
  return wal;
}
const walSql = (pid: number) => `SELECT json_build_object('bytes',wal_bytes,'fpi',wal_fpi,'records',wal_records)
FROM pg_stat_get_backend_wal(${pid});`;
export const databaseIoSql = `SELECT json_build_object('hit',blks_hit,'read',blks_read,'tempFiles',temp_files,'tempBytes',temp_bytes)
FROM pg_stat_database WHERE datname=current_database();`;
type DatabaseIo = Record<'hit' | 'read' | 'tempFiles' | 'tempBytes', number>;
const subtract = (before: number, after: number) => {
  const value = after - before;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid statistics delta');
  return value;
};
export function rowDelta(before: RowStats, after: RowStats): RowStats {
  return Object.fromEntries(Object.entries(before).map(([table, row]) => [table, {
    insert: subtract(row.insert, after[table].insert), update: subtract(row.update, after[table].update),
    delete: subtract(row.delete, after[table].delete),
  }]));
}

export interface Phase {
  elapsedMs: number;
  rows: RowStats;
  writerWal: Wal;
  clusterWalBytes: number;
  databaseIo?: DatabaseIo;
}

export function lifecycleTotals(phases: Phase[]) {
  const fields = ['bytes', 'fpi', 'records'] as const;
  return {
    rows: phases.reduce((sum, phase) => sum + positionChanges(phase.rows), 0),
    writerWal: Object.fromEntries(fields.map(key => [key, phases.reduce((sum, phase) => sum + phase.writerWal[key], 0)])) as Wal,
    clusterWalBytes: phases.reduce((sum, phase) => sum + phase.clusterWalBytes, 0),
  };
}

export async function beginPhase(writer: Session, observer: Session) {
  const pid = Number(await writer.query('SELECT pg_backend_pid();'));
  const collect = async () => {
    await observer.query('SELECT pg_stat_clear_snapshot();');
    const rows = JSON.parse(await observer.query(allTableStats)) as RowStats;
    const wal = requireWriterWal(JSON.parse(await observer.query(walSql(pid))) as Wal, 'backend', false);
    const lsn = await observer.query('SELECT pg_current_wal_insert_lsn();');
    const io = JSON.parse(await observer.query(databaseIoSql)) as DatabaseIo;
    return { rows, wal, lsn, io };
  };
  const before = await collect();
  const started = performance.now();
  return async (): Promise<Phase> => {
    const elapsedMs = performance.now() - started;
    await writer.query('SELECT pg_stat_force_next_flush();');
    const after = await collect();
    const clusterWalBytes = Number(await observer.query(`SELECT pg_wal_lsn_diff('${after.lsn}','${before.lsn}');`));
    if (!Number.isSafeInteger(clusterWalBytes) || clusterWalBytes < 0) throw new Error('invalid cluster WAL window');
    const databaseIo = Object.fromEntries((['hit', 'read', 'tempFiles', 'tempBytes'] as const)
      .map(key => [key, subtract(before.io[key], after.io[key])])) as DatabaseIo;
    return { elapsedMs, rows: rowDelta(before.rows, after.rows),
      writerWal: requireWriterWal({ bytes: subtract(before.wal.bytes, after.wal.bytes), fpi: subtract(before.wal.fpi, after.wal.fpi),
        records: subtract(before.wal.records, after.wal.records) }, 'phase', false), clusterWalBytes, databaseIo };
  };
}

export async function capturePhase<T>(writer: Session, observer: Session, work: () => Promise<T>) {
  const finish = await beginPhase(writer, observer);
  const result = await work();
  return { result, ...await finish() };
}

export const setScope = scopedBegin;
export const gcChunk = 4096;
export const gcHoldLimit = cLimits.sql.gcAndMark;
export const gcLock = `hashtextextended(${org}::text,142)`;
export const wall = (name: string) => `SELECT extract(epoch FROM clock_timestamp())*1000 AS ${name} \\gset\n`;
export const clockMs = 'extract(epoch FROM clock_timestamp())*1000';

export const storageSql = `SELECT jsonb_object_agg(relname,jsonb_build_object(
    'heapBytes',pg_relation_size(relid),'indexBytes',pg_indexes_size(relid),
    'totalBytes',pg_total_relation_size(relid),'deadTuples',n_dead_tup))
  FROM pg_stat_user_tables WHERE relname IN (${positionTables.map(t => `'${t}'`).join(',')});`;
