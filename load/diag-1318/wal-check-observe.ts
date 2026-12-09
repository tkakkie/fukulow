import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cgroupIo, count } from './counters.ts';

export async function readWalDirectoryBytes(read: (query: string) => Promise<string>) {
  const raw = await read('SELECT coalesce(sum(size), 0) FROM pg_ls_waldir();');
  assert.match(raw, /^\d+$/, 'unreadable pg_wal size');
  return count(Number(raw), 'pg_wal bytes');
}

export const observationSql = `WITH activity AS MATERIALIZED (
  SELECT backend_type, wait_event_type, wait_event, query
  FROM pg_stat_activity WHERE pid <> pg_backend_pid()
)
SELECT jsonb_build_object(
  'at', floor(extract(epoch FROM clock_timestamp()) * 1000),
  'lsn', pg_current_wal_insert_lsn(),
  'started', pg_postmaster_start_time(),
  'dbReset', (SELECT stats_reset FROM pg_stat_database WHERE datname=current_database()),
  'walReset', w.stats_reset, 'checkpointReset', c.stats_reset,
  'walBytes', w.wal_bytes, 'fpi', w.wal_fpi, 'requested', c.num_requested, 'timed', c.num_timed,
  'messages', (SELECT n_tup_ins FROM pg_stat_user_tables WHERE relid='public.messages'::regclass),
  'autovacuums', (SELECT autovacuum_count FROM pg_stat_user_tables WHERE relid='public.message_search_terms'::regclass),
  'vacuumWorkers', (SELECT coalesce(jsonb_agg(query), '[]') FROM activity WHERE backend_type='autovacuum worker'),
  'waits', (SELECT jsonb_agg(to_jsonb(groups) ORDER BY backend_type, wait_event_type, wait_event) FROM (
    SELECT backend_type, wait_event_type, wait_event, count(*) AS backends
    FROM activity GROUP BY backend_type, wait_event_type, wait_event
  ) groups)
) FROM pg_stat_wal w CROSS JOIN pg_stat_checkpointer c;`;

export function parseObservation(raw: string, io: string, target: number) {
  const s = JSON.parse(raw);
  type Wait = {backend_type: string; wait_event_type: string | null; wait_event: string | null; backends: number};
  const resets = [s.started, s.dbReset, s.walReset, s.checkpointReset];
  assert.ok(resets.every((value, i) => (i === 1 && value === null) || typeof value === 'string' && Number.isFinite(Date.parse(value))),
    'unreadable PostgreSQL statistics reset or start time');
  assert.match(s.lsn, /^[A-F\d]+\/[A-F\d]+$/i, 'unreadable LSN');
  assert.ok(Array.isArray(s.waits) && s.waits.length > 0 && s.waits.every((row: Wait) =>
    typeof row.backend_type === 'string' && row.backend_type &&
    (row.wait_event_type === null && row.wait_event === null ||
      typeof row.wait_event_type === 'string' && typeof row.wait_event === 'string') &&
    count(row.backends, 'backends per wait event') > 0), 'unreadable wait events');
  const workers: unknown = s.vacuumWorkers;
  assert.ok(Array.isArray(workers) && workers.every((query): query is string => typeof query === 'string'), 'unreadable autovacuum activity');
  assert.ok(workers.every(query => !/to prevent wraparound|\b(?:pg_catalog|information_schema)\./.test(query)),
    'catalog or anti-wraparound vacuum overlapped the WAL check window');
  const writes = Object.fromEntries(Object.entries(cgroupIo(io)).filter(([key]) => key.endsWith('.wbytes')));
  return {target, at: count(s.at, 'observation time'), lsn: s.lsn as string, resets, writes,
    waits: s.waits as Wait[], vacuumWorkers: workers,
    counters: {walBytes: count(s.walBytes, 'WAL bytes'), fpi: count(s.fpi, 'full-page images'),
      requested: count(s.requested, 'requested checkpoints'), timed: count(s.timed, 'timed checkpoints'),
      messages: count(s.messages, 'Message inserts'), autovacuums: count(s.autovacuums, 'term autovacuums')}};
}

type Observation = ReturnType<typeof parseObservation>;

export function observationDelta(before: Observation, after: Observation) {
  assert.deepEqual(after.resets, before.resets, 'PostgreSQL statistics reset during WAL check');
  assert.ok(after.at >= before.at, 'WAL check observation time regressed');
  assert.deepEqual(Object.keys(after.writes).sort(), Object.keys(before.writes).sort(), 'disk write inventory changed');
  const diff = (a: number, b: number, key: string) => count(b - a, `${key} delta`);
  const diskWriteBytes = count(Object.keys(before.writes)
    .reduce((sum, key) => sum + diff(before.writes[key], after.writes[key], key), 0), 'disk writes');
  const {walBytes, fpi, requested, timed, messages, autovacuums} = before.counters;
  const end = after.counters;
  return {walBytes: diff(walBytes, end.walBytes, 'WAL bytes'), fpi: diff(fpi, end.fpi, 'full-page images'),
    requested: diff(requested, end.requested, 'requested checkpoints'), timed: diff(timed, end.timed, 'timed checkpoints'),
    messages: diff(messages, end.messages, 'Message inserts'), autovacuums: diff(autovacuums, end.autovacuums, 'term autovacuums'),
    diskWriteBytes};
}

export async function readObservation(read: (query: string) => Promise<string>, ioFile: string, target: number) {
  const raw = await read(observationSql);
  return parseObservation(raw, readFileSync(ioFile, 'utf8'), target);
}
