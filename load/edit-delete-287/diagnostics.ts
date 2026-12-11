import { spawnSync } from 'node:child_process';
import { walWindow, type Snapshot, type Stack } from '../slice5/stack.ts';
import { nearestRank } from '../harness-core/nearest-rank.ts';
import { diagnosticError } from './wal-retention.ts';

export function watchedRelations(stack: Stack): number[] {
  return JSON.parse(stack.sql(`WITH tables AS (
    SELECT oid, reltoastrelid FROM pg_class WHERE oid IN
      ('public.messages'::regclass, 'public.channel_log'::regclass, 'public.message_search_terms'::regclass)
  ), heaps AS (
    SELECT oid FROM tables UNION ALL SELECT reltoastrelid FROM tables WHERE reltoastrelid <> 0
  )
  SELECT json_agg(oid::bigint ORDER BY oid) FROM heaps`));
}

export const elapsedWall = () => performance.timeOrigin + performance.now();

export function logs(container: string, since: number) {
  const result = spawnSync('docker', ['logs', '--timestamps', '--since', new Date(since).toISOString(), container],
    {encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 ** 2});
  if (result.status !== 0) throw new Error('Cannot collect Docker logs');
  return `${result.stdout}\n${result.stderr}`;
}

export function transactionTimes(log: string, operation: 'edit' | 'delete') {
  const transactions = new Map<string, {started: number; mutation: boolean}>();
  const times: {backend: string; started: number; committed: number; ms: number}[] = [];
  // Duration logging gives statement finishes. Parse and Bind for extended protocol are separate.
  for (const line of log.split('\n')) {
    const row = /^\S+ (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} UTC) \[([\da-f.]+)\] fukulow_app fukulow \| LOG:\s+duration: ([\d.]+) ms\s+(?:statement:|execute \S+:)\s+(.*)$/i.exec(line);
    if (!row) continue;
    const [, timestamp, backend, duration, statement] = row;
    const finish = Date.parse(timestamp);
    if (!Number.isFinite(finish)) continue;
    if (/^BEGIN\b/i.test(statement)) {
      transactions.set(backend, {started: finish - Number(duration), mutation: false});
      continue;
    }
    const tx = transactions.get(backend);
    if (!tx) continue;
    if (/^INSERT INTO (?:public\.)?channel_log\b/i.test(statement)) tx.mutation = true;
    if (/^(?:COMMIT|ROLLBACK)\b/i.test(statement)) {
      transactions.delete(backend);
      if (tx.mutation && /^COMMIT/i.test(statement) && finish >= tx.started)
        times.push({backend, started: tx.started, committed: finish, ms: finish - tx.started});
    }
  }
  return {operation, source: 'PostgreSQL backend BEGIN start to COMMIT completion', times};
}

export function databaseWindow(stack: Stack, before: Snapshot, after: Snapshot,
  from: number, to: number, readLogs = logs) {
  const wal = walWindow(stack, before, after);
  const autovacuum = readLogs(stack.db, from).split('\n').flatMap(line => {
    const at = Date.parse(line.split(' ', 1)[0]);
    if (at < from || at > to || !Number.isFinite(at)) return [];
    const event = /automatic (vacuum|analyze) of table "([^"]+)"/.exec(line);
    return event ? [{at, kind: event[1], relation: event[2]}] : [];
  });
  return {before, after, wal, fullPageImages: before.walReset === after.walReset && after.wal.fpi >= before.wal.fpi ?
    after.wal.fpi - before.wal.fpi : null, autovacuum};
}

export async function exactFullPageImages(before: string, after: string, query: (sql: string) => Promise<string>) {
  try {
    for (const lsn of [before, after]) if (!/^[0-9A-F]+\/[0-9A-F]+$/.test(lsn)) throw new Error('Invalid WAL boundary');
    if (before === after) return {fullPageImages: {count: 0, bytes: 0}};
    const fullPageImages = JSON.parse(await query(`SELECT json_build_object('count', count(*) FILTER (WHERE block_fpi_length > 0),
      'bytes', coalesce(sum(block_fpi_length),0)) FROM pg_get_wal_block_info('${before}', '${after}', false)`)) as
      {count: number; bytes: number};
    return {fullPageImages};
  } catch (error) {
    return {fullPageImages: null, fullPageImagesReason: diagnosticError(error)};
  }
}

export function throughput(latencies: number[], completed: number, totalMs: number, refusals: number, writer: object) {
  const sorted = [...latencies].sort((a, b) => a - b);
  return {totalMs, completed, operationsPerSecond: completed / (totalMs / 1000), refusals,
    p50Ms: nearestRank(sorted, 0.50), p95Ms: nearestRank(sorted, 0.95), p99Ms: nearestRank(sorted, 0.99), writer};
}
