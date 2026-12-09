import { randomUUID } from 'node:crypto';
import { evictionReason, statementSQL } from '../../diag-621/c3-statements.ts';
import { hasStatementFields, type Statement } from '../../diag-621/validity.ts';
import type { Arm } from '../../slice5/config.ts';
import { dbSettings } from '../../slice5/config.ts';
import { snapshot, sleep, walWindow, type Seeded, type Stack } from '../../slice5/stack.ts';
import { appliedSettingsSQL, watchedRelationsSQL } from '../../slice5/fixture.ts';
import { uuidPattern } from './client.ts';
import type { ProbeArm } from './config.ts';
import { repeatSettingsSQL } from './p2-db.ts';

const pgOptions = {
  shared_preload_libraries: 'pg_stat_statements,auto_explain',
  logging_collector: 'on',
  log_destination: 'jsonlog',
  log_rotation_age: '0',
  log_rotation_size: '0',
  'auto_explain.log_analyze': 'on',
  'auto_explain.log_timing': 'on',
  'auto_explain.log_triggers': 'on',
  'auto_explain.log_format': 'json',
  'auto_explain.log_parameter_max_length': '0',
  'auto_explain.sample_rate': '0.1',
};
export const dbOptions = Object.entries(pgOptions).flatMap(([key, value]) => ['-c', `${key}=${value}`]);

function scope(seeded: Seeded) {
  const { organization, channels: [channel] } = seeded;
  if (![organization, channel].every(id => uuidPattern.test(id))) throw new Error('Invalid fixture identifiers');
  return { organization, channel, where: `organization_id='${organization}' AND channel_id='${channel}'` };
}

async function enablePlanSampling(stack: Stack) {
  stack.sql("ALTER SYSTEM SET auto_explain.log_min_duration = '0'");
  if (stack.sql('SELECT pg_reload_conf()') !== 't') throw new Error('PostgreSQL refused plan sampling reload');
  for (let i = 0; i < 40; i++) {
    if (stack.sql('SHOW auto_explain.log_min_duration') === '0') return;
    await sleep(50);
  }
  throw new Error('PostgreSQL plan sampling did not activate');
}

export async function prepareCollector(stack: Stack, seeded: Seeded, repeat = false) {
  await enablePlanSampling(stack);
  const { organization, where } = scope(seeded);
  // This connection uses the actual app role. Its prepared statements are session-local.
  const readRole = (sql: string) => stack.dc('exec', '-T', 'db', 'sh', '-c',
    'PGPASSWORD="$POSTGRES_APP_PASSWORD" psql -X -qAt -v ON_ERROR_STOP=1 -h 127.0.0.1 -U fukulow_app -d fukulow -c "$1"', 'probe', sql);
  const role = JSON.parse(readRole(`SELECT json_build_object('role',current_user,'rls',row_security_active('public.messages'),
    'withoutScope', EXISTS(SELECT 1 FROM messages LIMIT 1),
    'planCacheMode',current_setting('plan_cache_mode'),'companionPreparedStatements',(SELECT count(*) FROM pg_prepared_statements),
    'statementTrack',current_setting('pg_stat_statements.track'),'statementUtility',current_setting('pg_stat_statements.track_utility'),
    'statementPlanning',current_setting('pg_stat_statements.track_planning'),
    'synchronousCommit',current_setting('synchronous_commit'),'planSampleRate',current_setting('auto_explain.sample_rate'),
    'planMinDuration',current_setting('auto_explain.log_min_duration')
    ${repeat ? `, 'repeat', ${repeatSettingsSQL}` : ''}); `));
  const scoped = readRole(`BEGIN; SET LOCAL "fukulow.organization_id" = '${organization}';
    SELECT EXISTS(SELECT 1 FROM messages WHERE ${where}); ROLLBACK;`);
  if (role.role !== 'fukulow_app' || role.rls !== true || role.withoutScope !== false || scoped !== 't' ||
    role.synchronousCommit !== 'on' || role.statementTrack !== 'all' || role.statementUtility !== 'on' ||
    role.planSampleRate !== pgOptions['auto_explain.sample_rate'] || role.planMinDuration !== '0')
    throw new Error('App role, RLS, durability or plan sampling preflight failed');
  const settings = JSON.parse(stack.sql(appliedSettingsSQL));
  if (settings.channelLogMatches !== true || Number(settings.settings.max_wal_size) !== 8192 ||
    Number(settings.settings.checkpoint_timeout) !== 1800 || settings.settings.synchronous_commit !== 'on' ||
    !settings.messages?.includes('autovacuum_vacuum_insert_threshold=-1') ||
    !settings.messagesToast?.includes('autovacuum_vacuum_insert_threshold=-1'))
    throw new Error(`Slice 5 settings failed to apply (${JSON.stringify(dbSettings)})`);
  const watched = JSON.parse(stack.sql(watchedRelationsSQL)) as number[];
  if (!watched.length || !watched.every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error('Watched WAL relations missing');
  return { role: { ...role, withScope: true }, settings, watched };
}

export function channelSequence(stack: Stack, seeded: Seeded) {
  const value = stack.sql(`SELECT seq FROM channel_message_sequences WHERE ${scope(seeded).where}`);
  const seq = Number(value);
  if (!value || !Number.isSafeInteger(seq) || seq < 1) throw new Error('Fixture Channel sequence is missing');
  return seq;
}

export type Commit = { key: string; id: string; seq: number; termRows: number };

export type RustCommit = Commit & { matchesTermBytes?: boolean; termHex?: string[] | null };

export function rustCommittedRows(stack: Stack, seeded: Seeded, startSeq: number, withoutMaintenance = false): RustCommit[] {
  const { where } = scope(seeded);
  // Without the maintenance index, read the Channel's term rows once instead of scanning its lookup prefix for every Message.
  const committed = withoutMaintenance ? `
    WITH sent AS MATERIALIZED (
      SELECT client_message_id AS key, id, seq FROM messages WHERE ${where} AND seq>${startSeq}
    ), term_sets AS MATERIALIZED (
      SELECT message_id, array_agg(convert_to(term, 'UTF8') ORDER BY convert_to(term, 'UTF8')) AS terms
      FROM message_search_terms WHERE ${where} GROUP BY message_id
    ), committed AS MATERIALIZED (
      SELECT sent.*, coalesce(term_sets.terms, '{}'::bytea[]) AS terms
      FROM sent LEFT JOIN term_sets ON term_sets.message_id=sent.id
    )` : `WITH committed AS MATERIALIZED (
    SELECT m.organization_id, m.channel_id, m.client_message_id AS key, m.id, m.seq,
      ARRAY(SELECT convert_to(t.term, 'UTF8') FROM message_search_terms t
        WHERE t.organization_id=m.organization_id AND t.message_id=m.id AND t.channel_id=m.channel_id
        ORDER BY convert_to(t.term, 'UTF8')) AS terms
    FROM messages m WHERE ${where} AND seq>${startSeq}
  )`;
  // Compare bytea arrays inside PostgreSQL. Export the exact reference set once per window.
  return JSON.parse(stack.sql(`${committed}, reference AS (
    SELECT seq, terms FROM committed ORDER BY seq LIMIT 1
  )
  SELECT coalesce(json_agg(s ORDER BY s.seq), '[]') FROM (
    SELECT c.key, c.id, c.seq, cardinality(c.terms) AS "termRows", c.terms = r.terms AS "matchesTermBytes",
      CASE WHEN c.seq = r.seq THEN ARRAY(SELECT encode(term, 'hex') FROM unnest(c.terms) WITH ORDINALITY AS x(term, n)
        ORDER BY n) END AS "termHex"
    FROM committed c CROSS JOIN reference r
  ) s;`));
}

export function committedRows(stack: Stack, seeded: Seeded, arm: Arm, startSeq: number): Commit[] {
  const { where } = scope(seeded);
  const terms = arm === 'A' ? `(SELECT count(*) FROM message_search_terms t
    WHERE t.organization_id=m.organization_id AND t.message_id=m.id AND t.channel_id=m.channel_id)` : '0';
  return JSON.parse(stack.sql(`SELECT coalesce(json_agg(s ORDER BY s.seq), '[]') FROM (
    SELECT m.client_message_id AS key, m.id, m.seq, ${terms} AS "termRows"
    FROM messages m WHERE ${where} AND seq>${startSeq}) s;`));
}

export function rustWatchedRelations(stack: Stack, arm: ProbeArm) {
  const extra: number[] = JSON.parse(stack.sql(`SELECT coalesce(json_agg(r.oid::bigint), '[]')
    FROM pg_class t JOIN pg_class r ON r.oid IN (t.oid, t.reltoastrelid)
    WHERE t.oid = to_regclass('public.message_search_terms');`));
  if (!Array.isArray(extra) || !extra.every(n => Number.isSafeInteger(n) && n > 0) ||
    (arm === 'B' ? extra.length !== 0 : extra.length < 1))
    throw new Error('Search term relation does not match the pinned arm');
  return extra;
}

export function databaseStatsReset(stack: Stack) {
  return stack.sql("SELECT coalesce(stats_reset::text, 'never') FROM pg_stat_database WHERE datname=current_database();");
}

type StatementWindow = { statements: Statement[]; evictions: number; reset: string };
export function statementSnapshot(stack: Stack): StatementWindow {
  const stats = JSON.parse(stack.sql("SELECT json_build_object('evictions',dealloc,'reset',stats_reset) FROM pg_stat_statements_info"));
  const statements = JSON.parse(stack.sql(statementSQL)) as Statement[];
  if (!hasStatementFields(statements) || !statements.length || !Number.isSafeInteger(stats.evictions) || !stats.reset)
    throw new Error('App role statement statistics are unavailable');
  return { ...stats, statements };
}

export function statementDelta(before: StatementWindow, after: StatementWindow) {
  const eviction = evictionReason(before.evictions, after.evictions);
  if (eviction || before.reset !== after.reset) throw new Error(eviction ?? 'pg_stat_statements reset during the sample');
  const key = (s: Statement) => `${s.toplevel}/${s.queryid}`;
  const old = new Map(before.statements.map(s => [key(s), s]));
  const rows: Statement[] = [];
  for (const row of after.statements) {
    const prev = old.get(key(row));
    old.delete(key(row));
    const delta = { ...row, calls: row.calls - (prev?.calls ?? 0),
      total_exec_time: row.total_exec_time - (prev?.total_exec_time ?? 0),
      wal_bytes: Number(row.wal_bytes) - Number(prev?.wal_bytes ?? 0),
      wal_records: row.wal_records - (prev?.wal_records ?? 0), wal_fpi: row.wal_fpi - (prev?.wal_fpi ?? 0) };
    const values = [delta.calls, delta.total_exec_time, delta.wal_bytes, delta.wal_records, delta.wal_fpi];
    if (values.some(value => !Number.isFinite(value) || value < 0) || (!delta.calls && values.some(value => value > 0)))
      throw new Error('pg_stat_statements counters went backwards or updated without calls');
    if (delta.calls) rows.push(delta);
  }
  if (old.size || !rows.length) throw new Error('pg_stat_statements rows went missing');
  return rows;
}

type LogOffset = { file: string; size: number };
export function logOffset(stack: Stack): LogOffset {
  const offset = JSON.parse(stack.sql(`SELECT json_build_object('file', pg_current_logfile('jsonlog'),
    'size',(pg_stat_file(pg_current_logfile('jsonlog'))).size);`));
  if (!/^log\/[a-zA-Z0-9_.-]+\.json$/.test(offset.file) || !Number.isSafeInteger(offset.size) || offset.size < 0)
    throw new Error('PostgreSQL JSON log is unavailable');
  return offset;
}

export type Trigger = { 'Trigger Name': string; Time: number; Calls: number };
export type MessagePlan = { timestamp: string; messageMs: number; plan: { 'Query Text': string; Triggers?: Trigger[] } };

export function messagePlans(log: string): MessagePlan[] {
  return log.trim().split('\n').filter(Boolean).flatMap(line => {
    const entry = JSON.parse(line) as { user?: string; timestamp: string; message?: string };
    if (entry.user !== 'fukulow_app') return [];
    const match = /^duration: ([\d.]+) ms\s+plan:\s*([\s\S]+)$/.exec(entry.message ?? '');
    if (!match) return [];
    const plan = JSON.parse(match[2]);
    if (!/^insert into (?:public\.)?messages\b/i.test(plan['Query Text']?.trim() ?? '')) return [];
    return [{ timestamp: entry.timestamp, messageMs: Number(match[1]), plan }];
  });
}

export async function collectLog(stack: Stack, start: LogOffset) {
  const marker = `DIAGNOSTIC_515_SEND_END_${randomUUID()}`;
  stack.sql(`DO $$ BEGIN RAISE LOG '${marker}'; END $$;`);
  for (let i = 0; i < 20; i++) {
    const end = logOffset(stack);
    if (end.file !== start.file || end.size < start.size) throw new Error('PostgreSQL plan log rotated');
    const log = stack.sql(`SELECT pg_read_file('${end.file}', ${start.size}, ${end.size - start.size});`);
    const boundary = log.indexOf(marker);
    if (boundary !== -1) return log.slice(0, Math.max(0, log.lastIndexOf('\n', boundary)));
    await sleep(50);
  }
  throw new Error('PostgreSQL log collector did not flush the sample boundary');
}

export function beforeWindow(stack: Stack, watched: number[]) {
  return { log: logOffset(stack), ...statementSnapshot(stack), wal: snapshot(stack, watched) };
}

export async function afterWindow(stack: Stack, watched: number[], before: ReturnType<typeof beforeWindow>, onLog?: (log: string) => void) {
  const wal = snapshot(stack, watched);
  const statements = statementSnapshot(stack);
  const log = await collectLog(stack, before.log);
  const plans = messagePlans(log);
  onLog?.(log);
  return { ...statements, wal, walDelta: walWindow(stack, before.wal, wal), plans };
}
