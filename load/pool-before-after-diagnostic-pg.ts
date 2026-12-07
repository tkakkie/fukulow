import { counterDeltas } from './pool-before-after-diagnostic-counters.ts';

type Counters = Record<string, number | null>;
type Group = { reset: string | null; counters: Counters };

// Classify inside PostgreSQL so neither activity text nor normalized SQL leaves the database.
// Arm A's output aliases fall beyond the default pg_stat_activity query limit.
const statementClass = String.raw`CASE
  WHEN query ~* '^\s*INSERT INTO messages \(' THEN 'messageInsert'
  WHEN query ~* '^\s*WITH unread_topics AS MATERIALIZED \(' THEN 'channelListCounts'
  WHEN query ~* '^\s*SELECT c\.channel_id, COALESCE\(s\.seq, 0\)'
    AND query LIKE '%AS main_unread_count%' AND query LIKE '%missing_position%' THEN 'channelListCounts'
  WHEN query ~* '^\s*SELECT id, password_hash FROM accounts WHERE email = .* FOR UPDATE' THEN 'signInLookup'
  WHEN query ~* '^\s*INSERT INTO account_sessions \(token_hash, account_id\)' THEN 'sessionInsert'
END`;

export const pgIdentityQuery = "SELECT json_build_object('pid',pg_backend_pid(),'applicationName',current_setting('application_name'))";
export const pgSampleQuery = (heavy: boolean) => `
WITH activity AS MATERIALIZED (
  SELECT coalesce(state, 'none') AS state,
    coalesce(wait_event_type, 'none') || ':' || coalesce(wait_event, 'none') AS wait,
    ${statementClass} AS statement,
    extract(epoch FROM (statement_timestamp()-xact_start))*1000 AS xact_ms,
    extract(epoch FROM (statement_timestamp()-query_start))*1000 AS query_ms
  FROM pg_stat_activity
  WHERE datname=current_database() AND usename='fukulow_app' AND backend_type='client backend' AND pid<>pg_backend_pid()
)
SELECT json_build_object(
  'state', (SELECT coalesce(json_object_agg(state, n), '{}') FROM
    (SELECT state, count(*) AS n FROM activity GROUP BY state) AS counts),
  'wait', (SELECT coalesce(json_object_agg(wait, n), '{}') FROM
    (SELECT wait, count(*) AS n FROM activity GROUP BY wait) AS counts),
  'activity', (SELECT coalesce(json_agg(row_to_json(a)), '[]') FROM
    (SELECT statement AS "lastStatement", state, wait, greatest(0,xact_ms) AS "transactionAgeMs",
      CASE WHEN state='active' AND query_ms IS NOT NULL THEN greatest(0,query_ms) END AS "activeQueryAgeMs"
      FROM activity WHERE xact_ms IS NOT NULL) AS a)${heavy ? `,
  'database', (SELECT row_to_json(d) FROM
    (SELECT xact_commit, blks_read, blks_hit, temp_files, temp_bytes, stats_reset
     FROM pg_stat_database WHERE datname=current_database()) AS d),
  'wal', (SELECT row_to_json(w) FROM pg_stat_wal AS w),
  'wal_io', (SELECT json_build_object('wal_sync', sum(fsyncs),
    'wal_sync_time', CASE WHEN current_setting('track_wal_io_timing')='on' THEN sum(fsync_time) END,
    'stats_reset', max(stats_reset)) FROM pg_stat_io WHERE object='wal'),
  'checkpointer', (SELECT row_to_json(c) FROM pg_stat_checkpointer AS c),
  'bgwriter', (SELECT row_to_json(b) FROM pg_stat_bgwriter AS b)` : ''});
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

type Activity = {lastStatement:string|null; state:string; wait:string; transactionAgeMs:number; activeQueryAgeMs:number|null};
const statementNames = ['messageInsert','channelListCounts','signInLookup','sessionInsert'];
export function parsePgSample(raw: string, heavy: boolean) {
  const data = JSON.parse(raw);
  const counters: Record<string, Group> = {};
  for (const [name, keys] of heavy ? Object.entries(groups) : []) {
    const group = data[name];
    if (!group || typeof group !== 'object') throw new Error('Missing PostgreSQL counter group');
    counters[name] = {reset: group.stats_reset ?? null, counters: Object.fromEntries(keys.map(key => {
      const value = group[key];
      if (value == null) return [key, null];
      if (!Number.isFinite(value) || value < 0) throw new Error('Invalid PostgreSQL counter');
      return [key, value];
    }))};
  }
  const activity: Activity[] = data.activity;
  const validAge = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  if (!Array.isArray(activity) || activity.some(row => !row || (row.lastStatement !== null && !statementNames.includes(row.lastStatement)) ||
      typeof row.state !== 'string' || typeof row.wait !== 'string' || !validAge(row.transactionAgeMs) ||
      (row.activeQueryAgeMs !== null && (row.state !== 'active' || !validAge(row.activeQueryAgeMs))))) {
    throw new Error('Invalid PostgreSQL activity sample');
  }
  return {state: counts(data.state), wait: counts(data.wait), counters, activity};
}

type PgSample = ReturnType<typeof parsePgSample>;
export function pgDeltas(current: PgSample, previous?: PgSample) {
  return Object.fromEntries(Object.entries(current.counters).map(([name, group]) => {
    const before = previous?.counters[name];
    return [name, counterDeltas(group.counters,before?.reset === group.reset ? before?.counters : undefined)];
  }));
}

const queryTextLimit = 512;
const topStatementLimit = 10;
// Keep bind placeholders. Cut DML text before quoted content or comments, and
// expose transaction control text only for the fixed commands below.
const statementText = String.raw`CASE
  WHEN query ~* '^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|VALUES)\s' THEN
    left(btrim(regexp_replace(regexp_replace(query, $redact$(['"]|--|/\*|\$(?![0-9])).*$redact$, ''), '\s+', ' ', 'g')), ${queryTextLimit})
  WHEN query ~* '^\s*(BEGIN|COMMIT|ROLLBACK)(\s+(READ ONLY|READ WRITE|ISOLATION LEVEL REPEATABLE READ))*\s*;?\s*$' THEN
    left(btrim(regexp_replace(query, '\s+', ' ', 'g')), ${queryTextLimit})
END`;

export function statementsQuery(detailed = false) {
  return `
WITH labeled AS (
  SELECT ${statementClass} AS stage, calls, total_exec_time${detailed ? `,
    queryid::text AS "queryId", ${statementText} AS query, rows, shared_blks_hit, shared_blks_read` : ''} FROM pg_stat_statements
  WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
    AND userid=(SELECT oid FROM pg_roles WHERE rolname='fukulow_app') AND toplevel
), grouped AS (
  SELECT stage, sum(calls) AS calls, sum(total_exec_time) AS "executionMs" FROM labeled WHERE stage IS NOT NULL GROUP BY stage
)
SELECT json_build_object('reset',stats_reset,'dealloc',dealloc,
  'statements',(SELECT coalesce(json_object_agg(stage,json_build_object('calls',calls,'executionMs',"executionMs")),'{}') FROM grouped)${detailed ? `,
  'entries',(SELECT coalesce(json_agg(json_build_object('queryId',"queryId",'query',query,'stage',stage,
    'calls',calls,'executionMs',total_exec_time,'rows',rows,'sharedBlocksHit',shared_blks_hit,
    'sharedBlocksRead',shared_blks_read)), '[]') FROM labeled)` : ''})
FROM pg_stat_statements_info;
`;
}

export const pgStatementsQuery = statementsQuery();

type DetailedStatement = {queryId:string;query:string|null;stage:string|null;calls:number;executionMs:number;
  rows:number;sharedBlocksHit:number;sharedBlocksRead:number};
type StatementSnapshot = {reset:string;dealloc:number;statements:Record<string,{calls:number;executionMs:number}>;
  entries?:DetailedStatement[]};

function assertStableStatements(before: StatementSnapshot, after: StatementSnapshot) {
  if (before.reset !== after.reset || before.dealloc !== after.dealloc) throw new Error('Statement statistics reset or evicted entries');
}

export function statementDeltas(before: StatementSnapshot, after: StatementSnapshot) {
  assertStableStatements(before,after);
  return Object.fromEntries(statementNames.flatMap(name => {
    const start = before.statements[name];
    const end = after.statements[name];
    if (!start && !end) return [];
    const calls = (end?.calls ?? 0)-(start?.calls ?? 0);
    const executionMs = (end?.executionMs ?? 0)-(start?.executionMs ?? 0);
    if (!Number.isSafeInteger(calls) || calls < 0 || !Number.isFinite(executionMs) || executionMs < 0) {
      throw new Error('Invalid statement statistics delta');
    }
    return [[name,{calls,executionMs,meanExecutionMs:calls ? executionMs/calls : null}]];
  }));
}

export function detailedStatementDeltas(before: StatementSnapshot, after: StatementSnapshot) {
  assertStableStatements(before,after);
  if (!Array.isArray(before.entries) || !Array.isArray(after.entries)) throw new Error('Missing detailed statement snapshots');
  const baseline = new Map(before.entries.map(row => [row.queryId,row]));
  const current = new Set(after.entries.map(row => row.queryId));
  if (baseline.size !== before.entries.length || current.size !== after.entries.length ||
      [...baseline.keys()].some(id => !current.has(id))) throw new Error('Unstable statement identities');
  const deltas = after.entries.map(({queryId,query,stage,...counters}) => {
    const start = baseline.get(queryId);
    const {calls,executionMs,rows,sharedBlocksHit,sharedBlocksRead} = counters;
    const delta = {calls:calls-(start?.calls ?? 0),executionMs:executionMs-(start?.executionMs ?? 0),
      rows:rows-(start?.rows ?? 0),sharedBlocksHit:sharedBlocksHit-(start?.sharedBlocksHit ?? 0),
      sharedBlocksRead:sharedBlocksRead-(start?.sharedBlocksRead ?? 0)};
    if (![delta.calls,delta.rows,delta.sharedBlocksHit,delta.sharedBlocksRead].every(n => Number.isSafeInteger(n) && n>=0) ||
        !Number.isFinite(delta.executionMs) || delta.executionMs<0) throw new Error('Invalid detailed statement statistics delta');
    return {queryId,query,stage,...delta};
  }).sort((a,b) => b.executionMs-a.executionMs || a.queryId.localeCompare(b.queryId));
  return {channelListCounts:deltas.filter(row => row.stage==='channelListCounts'),
    topByExecutionMs:deltas.filter(row => row.calls>0).slice(0,topStatementLimit)};
}
