import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { samplerBackend } from '../pool-before-after-diagnostic-sampler.ts';
import { recording } from './residual-plan.ts';

export const sampleSql = `WITH activity AS MATERIALIZED (
  SELECT pid, backend_type, state, wait_event_type, wait_event, query_start,
    CASE WHEN wait_event_type = 'Lock' THEN pg_blocking_pids(pid) ELSE '{}' END AS blockers
  FROM pg_stat_activity WHERE pid <> pg_backend_pid()
  AND (datname = current_database() OR backend_type = 'checkpointer')
)
SELECT jsonb_build_object(
  'at', floor(extract(epoch FROM clock_timestamp()) * 1000),
  'lsn', pg_current_wal_insert_lsn(), 'started', pg_postmaster_start_time(),
  'wal', (SELECT to_jsonb(w) FROM pg_stat_wal w),
  'checkpoint', (SELECT to_jsonb(c) FROM pg_stat_checkpointer c),
  'io', (SELECT jsonb_agg(i ORDER BY backend_type, object, context) FROM pg_stat_io i),
  'vm', (SELECT to_jsonb(vm) FROM pg_visibility_map_summary('public.message_search_terms'::regclass) vm),
  'vacuum', (SELECT coalesce(jsonb_agg(jsonb_build_object(
    'pid', v.pid, 'relid', v.relid::bigint, 'phase', v.phase, 'heap_blks_scanned', v.heap_blks_scanned::bigint
  ) ORDER BY v.pid), '[]') FROM pg_stat_progress_vacuum v WHERE v.datname=current_database()),
  'foreignMaintenance', EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type = 'autovacuum worker'
    AND (query LIKE '%to prevent wraparound%' OR query LIKE '%pg_catalog.%' OR query LIKE '%information_schema.%')),
  'activity', (SELECT coalesce(jsonb_agg(a ORDER BY pid), '[]') FROM activity a));`;

type Activity = {pid: number; backend_type: string; state: string | null; wait_event_type: string | null;
  wait_event: string | null; query_start: string | null; blockers: number[]};
type Vacuum = {pid: number; relid: number; phase: string; heap_blks_scanned: number};
type Pg = {at: number; lsn: string; started: string; wal: {stats_reset: string | null};
  checkpoint: {stats_reset: string | null}; io: {stats_reset: string | null}[]; vm: {all_visible: number; all_frozen: number}; vacuum: Vacuum[]; foreignMaintenance: boolean; activity: Activity[]};

export function parsePgSample(raw: string): Pg {
  const s = JSON.parse(raw) as Pg;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  const timestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
  assert.ok(count(s.at) && timestamp(s.started) && /^[A-F\d]+\/[A-F\d]+$/i.test(s.lsn), 'invalid PostgreSQL clock or LSN');
  const epoch = (value: unknown) => value === null || timestamp(value);
  assert.ok(epoch(s.wal?.stats_reset) && epoch(s.checkpoint?.stats_reset) &&
    Array.isArray(s.io) && s.io.length > 0 && s.io.every(row => epoch(row.stats_reset)), 'unreadable PostgreSQL I/O epochs');
  assert.ok(Array.isArray(s.activity) && s.activity.filter(a => a.backend_type === 'checkpointer').length === 1 &&
    s.activity.every(a => count(a.pid) && Array.isArray(a.blockers) && a.blockers.every(count)), 'unreadable PostgreSQL activity');
  assert.ok(s.vm && count(s.vm.all_visible) && count(s.vm.all_frozen) && s.vm.all_frozen <= s.vm.all_visible,
    'unreadable term visibility-map counts');
  assert.ok(Array.isArray(s.vacuum) && s.vacuum.every(v =>
    count(v.pid) && count(v.relid) && typeof v.phase === 'string' && count(v.heap_blks_scanned)), 'unreadable vacuum progress');
  assert.equal(s.foreignMaintenance, false, 'catalog or anti-wraparound vacuum overlapped residual recording');
  return s;
}

export async function openResidualPg(db: string, database: string, cgroup: string, signal: AbortSignal) {
  const abort = new AbortController();
  const child = spawn('docker', ['exec', '-i', '-e', 'PGAPPNAME=stage-w-residual-sampler', '-e',
    'PGOPTIONS=-c statement_timeout=600ms', db, 'sh', '-c', 'echo "$$"; exec psql "$@"', 'psql',
    '-XqAt', '-U', 'fukulow', '-d', database], {signal: AbortSignal.any([signal, abort.signal]), stdio: ['pipe', 'pipe', 'ignore']});
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => child.stdout.destroy());
  const close = () => {
    child.stdin.end();
    abort.abort();
  };
  async function line() {
    const row = await lines.next();
    assert.ok(!row.done, 'PostgreSQL sampler disconnected');
    return row.value;
  }
  async function query(sql: string, timeoutMs: number = recording.observerTimeoutMs) {
    const timer = setTimeout(close, timeoutMs);
    try {
      child.stdin.write(sql + '\n\\echo RESIDUAL_SQL_END\n');
      const value = await line();
      if (value === 'RESIDUAL_SQL_END') return null; // A server-side statement timeout returns no row.
      assert.equal(await line(), 'RESIDUAL_SQL_END', 'PostgreSQL sampler returned extra rows');
      return value;
    } finally { clearTimeout(timer); }
  }
  try {
    const timer = setTimeout(close, 4000);
    const psql = await line().finally(() => clearTimeout(timer));
    assert.match(psql, /^[1-9]\d*$/, 'invalid psql PID');
    const ids = await query("SELECT pg_backend_pid() || ':' || 'public.message_search_terms'::regclass::oid;", 4000);
    assert.match(ids ?? '', /^[1-9]\d*:[1-9]\d*$/, 'invalid PostgreSQL sampler identities');
    const [backend, relation] = ids!.split(':').map(Number);
    const [localPsql, localBackend] = await Promise.all([
      samplerBackend(cgroup, Number(psql)), samplerBackend(cgroup, backend),
    ]);
    return {close, relation, psql: localPsql.hostPid, backend: localBackend.hostPid, docker: child.pid!,
      async sample() { const raw = await query(sampleSql); return raw === null ? null : parsePgSample(raw); }};
  } catch (error) {
    close();
    throw error;
  }
}
