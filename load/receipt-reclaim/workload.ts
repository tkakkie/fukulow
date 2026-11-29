import { setTimeout as sleep } from 'node:timers/promises';
import { bucketMs, sampleLimitMs, type Cell } from './cells.ts';
import type { Fixture } from './fixture.ts';
import type { Poll } from './judge.ts';
import type { SqlSession } from './sql.ts';

export type Clock = { startMs: number; startUs: number; endUs: number };
export async function waitUntil(ms: number, signal: AbortSignal) {
  await sleep(Math.max(0, ms - performance.now()), undefined, { signal });
}

export async function writeArrivals(kind: 'expiring' | 'live', cell: Cell, f: Fixture,
  sql: SqlSession, clock: Clock, signal: AbortSignal) {
  const batches = [];
  const durationMs = cell.seconds * 1000;
  for (let offset = 0; offset < durationMs; offset += bucketMs) {
    const from = Math.ceil(offset * cell.rate / 1000);
    const to = Math.ceil((offset + bucketMs) * cell.rate / 1000);
    if (to === from) continue;
    // Schedule expiring rows ahead of expiry. Live rows are written during the cell.
    const leadMs = kind === 'expiring' ? 2 * bucketMs : 0;
    await waitUntil(clock.startMs + offset - leadMs, signal);
    await sql.query(f.arrivalsSql(kind, from, to, clock.startUs));
    batches.push({ offsetMs: offset, perOrganization: to - from, committedMs: performance.now() - clock.startMs });
  }
  const rows = batches.reduce((total, batch) => total + batch.perOrganization * cell.active, 0);
  const batchesCommittedAfterDeadline = batches.filter(batch =>
    batch.committedMs > batch.offsetMs + (kind === 'expiring' ? 0 : bucketMs)).length;
  return { rows, batchesCommittedAfterDeadline, batches };
}

export async function pollInitial(cell: Cell, f: Fixture, sql: SqlSession, clock: Clock, signal: AbortSignal) {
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
