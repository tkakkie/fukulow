import { counterDeltas } from './pool-before-after-diagnostic-counters.ts';

type Counters = Record<string, number | null>;
type Group = { reset: string | null; counters: Counters };

export const pgSampleQuery = `
WITH activity AS MATERIALIZED (
  SELECT coalesce(state, 'none') AS state,
    coalesce(wait_event_type, 'none') || ':' || coalesce(wait_event, 'none') AS wait
  FROM pg_stat_activity
  WHERE datname=current_database() AND usename='fukulow_app' AND backend_type='client backend'
)
SELECT json_build_object(
  'state', (SELECT coalesce(json_object_agg(state, n), '{}') FROM
    (SELECT state, count(*) AS n FROM activity GROUP BY state) AS counts),
  'wait', (SELECT coalesce(json_object_agg(wait, n), '{}') FROM
    (SELECT wait, count(*) AS n FROM activity GROUP BY wait) AS counts),
  'database', (SELECT row_to_json(d) FROM
    (SELECT xact_commit, blks_read, blks_hit, temp_files, temp_bytes, stats_reset
     FROM pg_stat_database WHERE datname=current_database()) AS d),
  'wal', (SELECT row_to_json(w) FROM pg_stat_wal AS w),
  'wal_io', (SELECT json_build_object('wal_sync', sum(fsyncs),
    'wal_sync_time', CASE WHEN current_setting('track_wal_io_timing')='on' THEN sum(fsync_time) END,
    'stats_reset', max(stats_reset)) FROM pg_stat_io WHERE object='wal'),
  'checkpointer', (SELECT row_to_json(c) FROM pg_stat_checkpointer AS c),
  'bgwriter', (SELECT row_to_json(b) FROM pg_stat_bgwriter AS b));
`;

const groups = {
  database: ['xact_commit','blks_read','blks_hit','temp_files','temp_bytes'],
  wal: ['wal_records','wal_bytes','wal_fpi','wal_buffers_full','wal_sync','wal_sync_time'],
  wal_io: ['wal_sync','wal_sync_time'],
  checkpointer: ['num_timed','num_requested','num_done','restartpoints_timed','restartpoints_req',
    'restartpoints_done','write_time','sync_time','buffers_written','slru_written'],
  bgwriter: ['buffers_clean','maxwritten_clean','buffers_alloc'],
};

function counts(input: Record<string, unknown>): Record<string, number> {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.values(input).some(value => !Number.isInteger(value) || Number(value) < 0)) {
    throw new Error('Invalid pg_stat_activity counts');
  }
  return input as Record<string, number>;
}

export function parsePgSample(raw: string) {
  const data = JSON.parse(raw);
  const counters: Record<string, Group> = {};
  for (const [name, keys] of Object.entries(groups)) {
    const group = data[name];
    if (!group || typeof group !== 'object') throw new Error('Missing PostgreSQL counter group');
    counters[name] = {reset: group.stats_reset ?? null, counters: Object.fromEntries(keys.map(key => {
      const value = group[key];
      if (value == null) return [key, null];
      if (!Number.isFinite(value) || value < 0) throw new Error('Invalid PostgreSQL counter');
      return [key, value];
    }))};
  }
  return {state: counts(data.state), wait: counts(data.wait), counters};
}

type PgSample = ReturnType<typeof parsePgSample>;
export function pgDeltas(current: PgSample, previous?: PgSample) {
  return Object.fromEntries(Object.entries(current.counters).map(([name, group]) => {
    const before = previous?.counters[name];
    return [name, counterDeltas(group.counters,before?.reset === group.reset ? before?.counters : undefined)];
  }));
}

export const pgStatementsInstalledQuery =
  "SELECT EXISTS (SELECT FROM pg_extension WHERE extname='pg_stat_statements')";
export const pgStatementsQuery = `
SELECT json_build_object('entries', count(*), 'calls', coalesce(sum(calls),0),
  'total_exec_time_ms', coalesce(sum(total_exec_time),0))
FROM pg_stat_statements
WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
  AND userid=(SELECT oid FROM pg_roles WHERE rolname='fukulow_app');
`;
