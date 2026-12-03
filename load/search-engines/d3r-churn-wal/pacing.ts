import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { db, full } from '../d3r-churn/design.ts';
import { plannedSlot } from '../d3r-churn/model.ts';
import { withSession } from '../d3r-churn/session.ts';
import type { Sql } from '../d3r/engine.ts';
import { mutate } from './operation.ts';
import type { Target } from './targets.ts';

export const slotMs = 1000 / full.rate;
// The diagnostic assigns one operation per slot, keeping the W2 clock and no-catch-up rule.
export const dueMs = (index: number) => plannedSlot(index, full.rate * full.modelSeconds) * slotMs;
export const nextDispatchMs = (index: number, previousSlot: number) => Math.max(dueMs(index), (previousSlot + 1) * slotMs);
export const lagMs = (index: number, startedMs: number) => Math.max(0, startedMs - dueMs(index));

export type Operation = Awaited<ReturnType<typeof mutate>> & {
  index: number; kind: Target['kind']; startedMs: number; completedMs: number; latencyMs: number; lagMs: number;
};

export async function modelSessions<T>(container: string, label: string, work: (sessions: Sql[]) => Promise<T>,
  open: Sql[] = []): Promise<T> {
  if (open.length === full.modelSessions) return work(open);
  return withSession(container, db, true, label, async sql => {
    assert.equal(await sql('SELECT 1;'), '1');
    return modelSessions(container, label, work, [...open, sql]);
  });
}

export async function pace(connections: Sql[], targets: Target[], bodies: string[], start: number, stop: AbortController,
  operations: Operation[]) {
  const {signal} = stop;
  const available = [...connections];
  const active = new Set<Promise<void>>();
  const elapsed = () => performance.now() - start;
  const planMs = targets.length * slotMs;
  let previousSlot = -1;
  try {
    for (const [index, target] of targets.entries()) {
      signal.throwIfAborted();
      if (!available.length) await Promise.race(active);
      signal.throwIfAborted();
      const due = nextDispatchMs(index, previousSlot);
      if (due >= planMs) break;
      const wait = due - elapsed();
      if (wait > 0) await delay(Math.ceil(wait), undefined, {signal});
      signal.throwIfAborted();
      const startedMs = elapsed();
      if (startedMs >= planMs) break;
      previousSlot = Math.max(due / slotMs, Math.floor(startedMs / slotMs));
      const sql = available.pop();
      assert.ok(sql, 'Missing MODEL session');
      const task = mutate(sql, target, bodies[index % bodies.length]).then(counts => {
        const completedMs = elapsed();
        operations.push({...counts, index, kind: target.kind, startedMs, completedMs,
          latencyMs: completedMs - startedMs, lagMs: lagMs(index, startedMs)});
      }).catch(error => stop.abort(error)).finally(() => {
        available.push(sql);
        active.delete(task);
      });
      active.add(task);
    }
  } finally {
    await Promise.all(active);
  }
  signal.throwIfAborted();
  const remaining = planMs - elapsed();
  if (remaining > 0) await delay(Math.ceil(remaining), undefined, {signal});
}
