import { maintenanceRelations, maintenanceSQL, type Maintenance } from '../diag-621/c3-fixture.ts';
import { evictionReason, statementSnapshotSQL } from '../diag-621/c3-statements.ts';
import { hasStatementFields, type Statement } from '../diag-621/validity.ts';
import { controlSQL, walCheckpoints, type Control, type Sql } from '../diag-621/window.ts';
import { logSettings } from '../diag-621/c3-logs.ts';

type Table = { name: string; inserts: number; updates: number; hot: number; indexBytes: number };
const blocks = ['shared_blks_hit', 'shared_blks_read', 'shared_blks_dirtied'] as const;
type PgStatement = Statement & Record<typeof blocks[number], number>;
export type DbSnapshot = { at: number; control: Control; dealloc: number; statements: PgStatement[];
  maintenance: Maintenance[]; tables: Table[]; statsReset: string | null };

const scalar = (query: string) => query.replace(/;$/, '');
export const dbSnapshotSQL = `SELECT json_build_object(
  'at', extract(epoch FROM statement_timestamp()) * 1000,
  'control', (${scalar(controlSQL)}),
  'dealloc', (SELECT dealloc FROM pg_stat_statements_info),
  'statsReset', (SELECT stats_reset FROM pg_stat_statements_info),
  'statements', (${scalar(statementSnapshotSQL(blocks))}),
  'maintenance', (${scalar(maintenanceSQL)}),
  'tables', (SELECT json_agg(t ORDER BY name) FROM (
    SELECT relname AS name, n_tup_ins AS inserts, n_tup_upd AS updates, n_tup_hot_upd AS hot,
      pg_indexes_size(relid) AS "indexBytes"
    FROM pg_stat_user_tables WHERE schemaname = 'public' AND relname IN (
      ${maintenanceRelations.map(name => `'${name}'`).join(', ')}
    )) t));`;

function statementDeltas(before: PgStatement[], after: PgStatement[]) {
  if (![before, after].every(rows => hasStatementFields(rows) && rows.every(row => blocks.every(key =>
    Number.isSafeInteger(row[key]) && row[key] >= 0)))) throw new Error('Statement evidence missing or malformed');
  const identity = (row: Statement) => JSON.stringify([row.toplevel, row.queryid]);
  const prior = new Map(before.map(row => [identity(row), row]));
  if (prior.size !== before.length || new Set(after.map(identity)).size !== after.length)
    throw new Error('Duplicate statement identity');
  const delta = after.flatMap(row => {
    const old = prior.get(identity(row));
    prior.delete(identity(row));
    const calls = row.calls - (old?.calls ?? 0);
    const totalExecMs = row.total_exec_time - (old?.total_exec_time ?? 0);
    const shared = Object.fromEntries(blocks.map(key => [key, row[key] - (old?.[key] ?? 0)]));
    if (![calls, totalExecMs, ...Object.values(shared)].every(value => Number.isFinite(value) && value >= 0))
      throw new Error('Statement counters decreased');
    return calls > 0 ? [{ query: row.query, queryid: row.queryid, toplevel: row.toplevel, calls, totalExecMs,
      meanExecMs: totalExecMs / calls, ...shared }] : [];
  });
  if (prior.size || !delta.length) throw new Error('Statement window evidence missing');
  return delta;
}

function tableDeltas(before: Table[], after: Table[]) {
  if (![before, after].every(rows => Array.isArray(rows) && rows.length === maintenanceRelations.length &&
    maintenanceRelations.every(name => rows.some(row => row.name === name)) &&
    rows.every(row => [row.inserts, row.updates, row.hot, row.indexBytes].every(value => Number.isSafeInteger(value) && value >= 0))))
    throw new Error('Controlled-table statistics missing or malformed');
  return after.map(row => {
    const old = before.find(table => table.name === row.name)!;
    const inserts = row.inserts - old.inserts, updates = row.updates - old.updates, hot = row.hot - old.hot;
    if (inserts < 0 || updates < 0 || hot < 0) throw new Error('Table counters decreased');
    return { name: row.name, inserts, updates, hot, indexBytesBefore: old.indexBytes, indexBytesAfter: row.indexBytes };
  });
}

export function maintenanceChanged(before: Maintenance[], after: Maintenance[]) {
  if (![before, after].every(rows => Array.isArray(rows) && new Set(rows.map(row => row.oid)).size === rows.length &&
    maintenanceRelations.every(name => rows.some(row => row.main && [name, `public.${name}`].includes(row.name))) &&
    rows.every(row => row.disabled && [row.vacuum, row.analyze].every(value => Number.isSafeInteger(value) && value >= 0))) ||
    before.length !== after.length || before.some(row => !after.some(next => next.oid === row.oid)))
    throw new Error('Controlled-table maintenance coverage missing');
  return after.filter(row => {
    const old = before.find(prior => prior.oid === row.oid)!;
    return row.vacuum !== old.vacuum || row.analyze !== old.analyze ||
      row.lastVacuum !== old.lastVacuum || row.lastAnalyze !== old.lastAnalyze;
  }).map(row => row.name);
}

export function pgLogWindow(log: string, start: number, end: number, db: string) {
  if (!logSettings.includes('log_timezone=UTC') || !log.trim()) throw new Error('PostgreSQL logs missing');
  const events = log.split('\n').flatMap(line => {
    const row = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d{3}) UTC \[[^\]]+\].*?\| (?:LOG|DETAIL):\s+(.*)$/.exec(line);
    if (!row) return [];
    const at = Date.parse(`${row[1]}T${row[2]}Z`);
    return at >= start && at < end ? [line] : [];
  });
  const maintenance = events.filter(line => /automatic (?:vacuum|analyze|aggressive vacuum)/i.test(line) &&
    maintenanceRelations.some(table => line.includes(`"${db}.public.${table}"`) ||
      line.includes(`"${db}.pg_toast.pg_toast_`)));
  return { maintenance, locks: events.filter(line => /still waiting for .*lock|acquired .*lock after/i.test(line)) };
}

export function databaseDelta(before: DbSnapshot, after: DbSnapshot, sql: Sql, log: string, start: number, end: number, db: string) {
  const reasons: string[] = [];
  if (![before.at, after.at].every(Number.isFinite) || before.at >= after.at) reasons.push('DB snapshot timestamps missing or contradictory');
  const eviction = evictionReason(before.dealloc, after.dealloc);
  if (eviction || before.statsReset !== after.statsReset) reasons.push(eviction ?? 'statement statistics reset');
  const wal = walCheckpoints(sql, before.control.lsn, after.control.lsn);
  if (!wal.ok || wal.records.length || before.control.checkpoint !== after.control.checkpoint || before.control.redo !== after.control.redo)
    reasons.push(wal.ok ? 'checkpoint started or completed in measured WAL' : wal.reason);
  const bytes = wal.ok ? Number(sql(`SELECT pg_wal_lsn_diff('${wal.to}','${wal.from}');`, 'read measured WAL bytes')) : null;
  if (bytes !== null && (!Number.isFinite(bytes) || bytes < 0)) reasons.push('WAL byte evidence malformed');
  const maintenance = maintenanceChanged(before.maintenance, after.maintenance), logs = pgLogWindow(log, start, end, db);
  if (maintenance.length || logs.maintenance.length) reasons.push('automatic maintenance on a controlled table in the window');
  return { reasons, wal, bytes, maintenance, logs, statements: statementDeltas(before.statements, after.statements),
    tables: tableDeltas(before.tables, after.tables) };
}
