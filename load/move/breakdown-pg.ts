import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Stack } from '../slice5/stack.ts';
import { appLogAnchor } from './diagnostic.ts';
import { breakdownSnapshotSql, breakdownStatementsSql, samplerCostSql } from './breakdown-sql.ts';

const exec = promisify(execFile);
type CounterRow = { stats_reset: string | null; [key: string]: number | string | null };
type IoRow = CounterRow & { backend_type: string; object: string; context: string };
type Snapshot = { at: number; settings: Record<string, string>; wal: CounterRow; io: IoRow[];
  info: { dealloc: number; stats_reset: string | null } };
export type BreakdownStatement = { queryId: string; topLevel: boolean; step: string; calls: number;
  totalMs: number; minMs: number; maxMs: number; stddevMs: number; rows: number; walBytes: number };

const readArgs = ['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', 'fukulow', '-c'];

export function counterDelta(before: CounterRow, after: CounterRow) {
  if (before.stats_reset !== after.stats_reset) return null;
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(after)) {
    if (typeof value !== 'number') continue;
    const old = before[key];
    if (typeof old !== 'number' || !Number.isFinite(value) || value < old) return null;
    result[key] = value - old;
  }
  return result;
}

export function ioDeltas(before: IoRow[], after: IoRow[]) {
  const key = (row: IoRow) => JSON.stringify([row.backend_type, row.object, row.context]);
  const prior = new Map(before.map(row => [key(row), row]));
  return after.map(row => {
    const old = prior.get(key(row));
    return { backend: row.backend_type, object: row.object, context: row.context, delta: old ? counterDelta(old, row) : null };
  });
}

export function lockLog(log: string, anchor: ReturnType<typeof appLogAnchor>, start: number, end: number) {
  const lines = log.split('\n');
  const retained = !!anchor && lines.includes(anchor.line);
  const events = lines.flatMap(line => {
    const match = /^(\S+) .*?\[(\d+)\] \[fukulow_app\] \[(-?\d+)\]\s+LOG:\s+process \d+ (still waiting for|acquired) ([A-Za-z]+Lock) on (.+?) after (\d+(?:\.\d+)?) ms/.exec(line);
    if (!match) return [];
    const [, stamp, pid, queryId, state, mode, target, ms] = match;
    const at = Date.parse(stamp);
    if (at < start || at > end || !Number.isFinite(at)) return [];
    // Never persist STATEMENT, DETAIL, object IDs or PostgreSQL's free-form target.
    const kind = /^(advisory lock|transaction|relation|tuple|object|virtual transaction)\b/.exec(target)?.[0] ?? 'other';
    return [{ at, pid: Number(pid), queryId: queryId === '0' ? null : BigInt.asIntN(64, BigInt(queryId)).toString(),
      state: state === 'acquired' ? 'acquired' : 'still waiting', mode, kind, ms: Number(ms) }];
  });
  return { retained, events };
}

export async function captureBreakdownPg(stack: Stack) {
  const failures: string[] = [];
  const read = async <T>(label: string, action: () => Promise<T>) => {
    try { return await action(); } catch { failures.push(label); return null; }
  };
  const sql = async (query: string) => (await exec('docker', ['exec', stack.db, ...readArgs, query],
    { timeout: 5000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
  const snapshot = async (): Promise<Snapshot> => JSON.parse(await sql(breakdownSnapshotSql));
  const before = await read('PostgreSQL before snapshot', snapshot);
  const anchor = await read('PostgreSQL log anchor', async () => {
    const { stdout, stderr } = await exec('docker', ['logs', '--timestamps', '--tail', '1', stack.db], { timeout: 5000 });
    return appLogAnchor(stdout, stderr);
  });
  return { async finish(start: number, end: number, committedSql: string) {
    const since = new Date((anchor?.at ?? start) - 1000).toISOString();
    const [after, statements, cost, lock, committed] = await Promise.all([
      read('PostgreSQL after snapshot', snapshot),
      read('PostgreSQL statement timings', async (): Promise<BreakdownStatement[]> =>
        (await sql(breakdownStatementsSql)).split('\n').filter(Boolean).map(line => JSON.parse(line))),
      read('PostgreSQL sampler cost', async (): Promise<{ calls: number; execMs: number }> =>
        JSON.parse(await sql(samplerCostSql))),
      read('PostgreSQL lock log', async () => {
        const { stdout, stderr } = await exec('docker', ['logs', '--timestamps', '--since', since, stack.db],
          { timeout: 5000, maxBuffer: 32 * 1024 * 1024 });
        return lockLog(stdout + '\n' + stderr, anchor ?? undefined, start, end);
      }),
      read('committed Messages', async (): Promise<{ count: number; at: number }> => JSON.parse(await sql(committedSql))),
    ]);
    const statementCountersIntact = Boolean(before && after && before.info.stats_reset === after.info.stats_reset &&
      before.info.dealloc === after.info.dealloc);
    return { before, after, statements, statementCountersIntact, cost, lock, committed, failures,
      wal: before && after ? counterDelta(before.wal, after.wal) : null,
      io: before && after ? ioDeltas(before.io, after.io) : null };
  } };
}
