export const samplerAlias = 'breakdown_wait_activity';

export const breakdownDbOptions = [
  'compute_query_id=on', 'track_io_timing=on', 'track_wal_io_timing=on', 'log_lock_waits=on',
  'log_parameter_max_length=0', 'log_parameter_max_length_on_error=0',
  'log_line_prefix=%m [%p] [%u] [%Q] ',
].flatMap(setting => ['-c', setting]);

// Match normalized SQL shapes inside PostgreSQL. Generic steps can be shared by read,
// preflight, Move and background work. Keep each query ID and nested level separate.
export const breakdownSteps = [
  ['COMMIT', '^commit[[:space:];]*$'],
  ['BEGIN', '^begin([[:space:];]|$)'],
  ['ROLLBACK', '^rollback[[:space:];]*$'],
  ['Context setup (shared)', '^select set_config\\([^,]*,[^,]*,[^,)]*\\)[[:space:];]*$'],
  ['Visibility', 'select visible from'],
  ['History generation', 'select history_generation from organizations'],
  ['Existing key', 'from messages where organization_id.*sender.*client_message_id'],
  ['DM check', 'select lower_member_id,higher_member_id from channels'],
  ['Channel lock', 'from channels.*for share'],
  ['Member lock', 'from users.*for share'],
  ['Grant lock', 'from channel_members.*for share'],
  ['Exclusive Channel barrier', 'pg_advisory_xact_lock\\('],
  ['Shared Channel barrier', 'pg_advisory_xact_lock_shared\\('],
  ['Sequence allocation', '^insert into channel_message_sequences'],
  ['Message insert', '^insert into messages '],
  ['Search term insert', '^insert into (public\\.)?message_search_terms '],
  ['Mention insert', '^insert into message_mentions '],
  ['Mention identity lookup (shared)', 'select id,[[:space:]]*name,[[:space:]]*deactivated_at.*from users.*any\\('],
  ['Topic writes', '^(insert into|update) topics '],
  ['Channel list counts', 'unread_topics as materialized'],
  ['Topic list', 'candidates as .*topic_read_positions'],
  ['Unread snapshot GC', 'public\\.unread_snapshot_gc(_organization)?\\('],
] as const;

const classify = `CASE ${breakdownSteps.map(([step, pattern]) =>
  `WHEN query ~* '${pattern}' THEN '${step}'`).join('\n')} ELSE 'Other SQL' END`;

export const breakdownSnapshotSql = `SELECT json_build_object(
  'at', extract(epoch FROM statement_timestamp()) * 1000,
  'settings', (SELECT json_object_agg(name, setting) FROM pg_settings
    WHERE name IN ('server_version_num', 'track_io_timing', 'track_wal_io_timing', 'log_lock_waits',
      'deadlock_timeout', 'compute_query_id', 'synchronous_commit', 'fsync', 'wal_sync_method',
      'pg_stat_statements.track', 'pg_stat_statements.track_utility', 'pg_stat_statements.track_planning')),
  'wal', (SELECT row_to_json(w) FROM pg_stat_wal w),
  'io', (SELECT json_agg(row_to_json(i) ORDER BY backend_type, object, context) FROM pg_stat_io i),
  'info', (SELECT row_to_json(i) FROM pg_stat_statements_info i))`;

// Called after the post-fixture reset. Min/max belong to that collection interval.
export const breakdownStatementsSql = `SELECT json_build_object(
  'queryId', queryid::text, 'topLevel', toplevel, 'step', ${classify},
  'calls', calls, 'totalMs', total_exec_time, 'minMs', min_exec_time,
  'maxMs', max_exec_time, 'stddevMs', stddev_exec_time, 'rows', rows, 'walBytes', wal_bytes)
FROM pg_stat_statements WHERE userid = 'fukulow_app'::regrole
  AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND calls > 0
ORDER BY toplevel DESC, total_exec_time DESC, queryid`;

export const samplerCostSql = `SELECT json_build_object('calls', coalesce(sum(calls), 0), 'execMs', coalesce(sum(total_exec_time), 0))
FROM pg_stat_statements WHERE toplevel AND userid = current_user::regrole AND query ~ 'AS ${samplerAlias}[;]?$'`;
