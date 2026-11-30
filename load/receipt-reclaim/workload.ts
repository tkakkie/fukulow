import { setTimeout as sleep } from 'node:timers/promises';
import { bucketMs, liveCommitLimitMs, sampleLimitMs, type Cell } from './cells.ts';
import type { Fixture } from './fixture.ts';
import type { Poll } from './judge.ts';
import type { SqlSession } from './sql.ts';

export type Clock = { startMs: number; startUs: number; endUs: number };
export async function waitUntil(ms: number, signal: AbortSignal) {
  await sleep(Math.max(0, ms - performance.now()), undefined, { signal });
}

export async function writeLive(cell: Cell, f: Fixture, sql: Pick<SqlSession, 'query'>, clock: Clock, signal: AbortSignal) {
  const batches = [];
  const durationMs = cell.seconds * 1000;
  const scheduledRows = Math.ceil(durationMs * cell.rate / 1000) * cell.active;
  let writeError: string | null = null;
  for (let offset = 0; offset < durationMs; offset += bucketMs) {
    const from = Math.ceil(offset * cell.rate / 1000);
    const to = Math.ceil(Math.min(offset + bucketMs, durationMs) * cell.rate / 1000);
    if (to === from) continue;
    await waitUntil(clock.startMs + offset, signal);
    try {
      const result = await sql.query(f.liveSql(from, to), false, 'rowCount');
      // The psql acknowledgement follows the implicit commit.
      const committedMs = performance.now() - clock.startMs;
      const committedRows = result === null || result === '' ? NaN : Number(result);
      if (!Number.isSafeInteger(committedRows) || committedRows < 0 || committedRows > (to - from) * cell.active)
        throw new Error('Invalid live batch row count');
      batches.push({ offsetMs: offset, perOrganization: to - from, committedMs, committedRows });
    } catch (error) {
      signal.throwIfAborted();
      // A failed acknowledgement can leave the commit status unknown. Do not retry it.
      writeError = error instanceof Error ? error.message : 'Live write failed';
      break;
    }
  }
  const committedRows = batches.reduce((total, batch) => total + batch.committedRows, 0);
  const batchesCommittedAfterDeadline = batches.filter(batch => batch.committedMs > batch.offsetMs + bucketMs).length;
  const lateBatches = batches.filter(batch => batch.committedMs > batch.offsetMs + liveCommitLimitMs).length;
  return { scheduledRows, committedRows, batchesCommittedAfterDeadline, lateBatches, writeError, batches };
}

export async function pollInitial(cell: Cell, f: Fixture, sql: Pick<SqlSession, 'query'>, clock: Clock, signal: AbortSignal) {
  const polls: Poll[] = [];
  for (let second = 1; second < cell.seconds; second++) {
    await waitUntil(clock.startMs + second * 1000, signal);
    const before = performance.now();
    const result = await sql.query(f.pollSql, true);
    const after = performance.now();
    const count = result === null || after - before >= sampleLimitMs ? null : Number(result);
    if (count !== null && (!Number.isSafeInteger(count) || count < 0 || count > cell.initialRows))
      throw new Error('Invalid tagged row count');
    polls.push({ second, elapsedMs: after - clock.startMs, rows: count });
  }
  return polls;
}
