import type { judgeMaintenance } from './maintenance.ts';
import type { ObserverSnapshot, StatementKey } from './statement-bracket.ts';

export type ObservedStatement = StatementKey & Readonly<{ query: string | null; calls: number }>;
export type StatementObservation = Readonly<{
  instance: string;
  dbid: number;
  observer: number;
  roles: Readonly<{ api: number; refill: number; purger: number; owner: number }>;
  entries: readonly ObservedStatement[];
}>;

export type ObserverSql = (sql: string) => string;
type AsyncObserverSql = (sql: string) => Promise<string>;
type ObserverRoles = { api: string; refill: string; purger: string };

// Run on the same instance the pinned arm is connected to, using the dedicated observer.
export function readStatementObservation(sql: ObserverSql, roles: ObserverRoles): StatementObservation;
export function readStatementObservation(sql: AsyncObserverSql, roles: ObserverRoles): Promise<StatementObservation>;
export function readStatementObservation(sql: ObserverSql | AsyncObserverSql, roles: ObserverRoles) {
  const role = (name: string) => {
    if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error('Invalid observer role identifier');
    return `'${name}'::regrole::oid::bigint`;
  };
  const raw = sql(`
    SET pg_stat_statements.track = 'none';
    SELECT json_build_object(
      'instance', (pg_control_system()).system_identifier::text || '/' || extract(epoch FROM pg_postmaster_start_time())::text,
      'dbid', d.oid::bigint,
      'observer', current_user::regrole::oid::bigint,
      'privileged', pg_has_role(current_user, 'pg_read_all_stats', 'USAGE'),
      'roles', json_build_object('api', ${role(roles.api)}, 'refill', ${role(roles.refill)},
        'purger', ${role(roles.purger)}, 'owner', d.datdba::bigint),
      'entries', COALESCE((SELECT json_agg(json_build_object(
        'dbid', s.dbid::bigint, 'userid', s.userid::bigint, 'toplevel', s.toplevel, 'queryid', s.queryid::text,
        'calls', s.calls, 'query', s.query))
        FROM pg_stat_statements s WHERE s.dbid = d.oid), '[]'::json)
    ) FROM pg_database d WHERE d.datname = current_database();
  `);
  return typeof raw === 'string' ? parseObservation(raw) : raw.then(parseObservation);
}

function parseObservation(raw: string): StatementObservation {
  const { privileged, ...observation } = JSON.parse(raw);
  if (privileged !== true) throw new Error('The observer must be able to read all statement statistics');
  return observation;
}

export type SnapshotRead = Readonly<{
  instance: string; dbid: number; snapshot: ObserverSnapshot;
  atMs?: number; activeMaintenance?: NonNullable<Parameters<typeof judgeMaintenance>[2]>;
}>;

// Use the same dedicated observer connection settings for both sides of the bracket.
export function readStatementSnapshot(
  sql: ObserverSql, maintenanceResets: Readonly<Record<string, string | null>>,
): SnapshotRead {
  const { instance, dbid, atMs, activeMaintenance, ...snapshot } = JSON.parse(sql(`
    SET pg_stat_statements.track = 'none';
    SELECT json_build_object(
      'instance', (pg_control_system()).system_identifier::text || '/' || extract(epoch FROM pg_postmaster_start_time())::text,
      'dbid', d.datid::bigint,
      'atMs', extract(epoch FROM clock_timestamp()) * 1000,
      'activeMaintenance', COALESCE((SELECT json_agg(json_build_object(
        'kind', p.kind, 'startMs', extract(epoch FROM a.query_start) * 1000, 'endMs', null,
        'relation', n.nspname || '.' || c.relname))
        FROM (SELECT pid, datid, relid, 'autovacuum' AS kind FROM pg_stat_progress_vacuum
              UNION ALL SELECT pid, datid, relid, 'autoanalyze' FROM pg_stat_progress_analyze) p
        JOIN pg_stat_activity a USING (pid) JOIN pg_class c ON c.oid=p.relid
        JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE p.datid=d.datid AND a.backend_type='autovacuum worker'), '[]'::json),
      'statementsReset', i.stats_reset, 'dealloc', i.dealloc, 'databaseReset', d.stats_reset,
      'entries', COALESCE((SELECT json_agg(json_build_object(
        'dbid', s.dbid::bigint, 'userid', s.userid::bigint, 'toplevel', s.toplevel, 'queryid', s.queryid::text,
        'statsSince', s.stats_since, 'calls', s.calls, 'query', s.query,
        'sharedHit', s.shared_blks_hit, 'sharedRead', s.shared_blks_read,
        'sharedDirtied', s.shared_blks_dirtied, 'sharedWritten', s.shared_blks_written,
        'localHit', s.local_blks_hit, 'localRead', s.local_blks_read,
        'localDirtied', s.local_blks_dirtied, 'localWritten', s.local_blks_written,
        'tempRead', s.temp_blks_read, 'tempWritten', s.temp_blks_written))
        FROM pg_stat_statements s WHERE s.dbid = d.datid), '[]'::json)
    ) FROM pg_stat_database d CROSS JOIN pg_stat_statements_info i WHERE d.datname = current_database();
  `));
  return { instance, dbid, atMs, activeMaintenance, snapshot: { ...snapshot, maintenanceResets } };
}
