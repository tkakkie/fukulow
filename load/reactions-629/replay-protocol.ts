import { randomUUID } from 'node:crypto';
import { commandBudget } from './bounded-exec.ts';
import { config } from './config.ts';
import { containerLogs } from './maintenance-log.ts';
import { protocolRequestCounts, type ProtocolSteps } from './protocol-log.ts';
import { withProtocolLogging } from './protocol-logging.ts';
import { withProtocolMarkers } from './protocol-markers.ts';
import type { RecordEvidence, ReplayArm } from './replay-calibration.ts';
import { replayDatabase } from './replay-database.ts';
import { replayUnitCount, type ReplayUnit } from './replay-schedule.ts';
import { withSerialReplayPages } from './replay-traffic.ts';
import { incompleteRequest } from './requests.ts';
import { roles } from './runner-stack.ts';
import { assertSessionWindow, nextSessionWindow, waitForSessionWindow, type SessionWindow } from './session-window.ts';
import { sessionRecheckCalls } from './statement-bindings.ts';
import { readStatementObservation } from './statement-observer.ts';

export async function replayProtocol(input: ReplayArm, units: readonly ReplayUnit[], save: RecordEvidence, signal?: AbortSignal) {
  const { stack, arm, fixture } = input;
  const database = replayDatabase(stack, roles.observer, roles.refill, roles.purger);
  const calls = async () => {
    const budget = commandBudget(signal);
    return sessionRecheckCalls(await readStatementObservation(query => database.sqlWithin(query, budget), database.roles));
  };
  return withProtocolLogging(database.sql, async () => {
    const evidence: (ProtocolSteps[] | null)[] = [];
    for (const [index, unit] of units.entries()) {
      signal?.throwIfAborted();
      const name = [unit.label, unit.surface, arm, 'protocol'].join('-');
      const refill = unit.surface === 'shared-refill';
      const role = refill ? database.roles.refill : database.roles.api;
      const expected = config.replay.timedRequestsPerBlock;
      const cohorts = config.replay.blockOrder.length;
      const cohort = (index + replayUnitCount(input.cell)) * cohorts;
      const batches: { id: string; requests: number; expected: number; raw?: string; window?: SessionWindow }[] = [];
      const steps: ProtocolSteps[] = [];
      let reason: string | undefined;
      let window: SessionWindow | undefined;
      try {
        await withSerialReplayPages(stack, arm, fixture, unit, cohort, async pages => {
          if (unit.surface === 'websocket') {
            if (!window || window.closeAt - performance.now() < config.replay.websocketSchedule.protocolBatchReserveMs)
              window = await nextSessionWindow(calls, signal);
            await waitForSessionWindow(window, signal);
          }
          const since = database.sql(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');`);
          const batch: typeof batches[number] = { id: randomUUID(), requests: 0, expected: pages.length, window };
          batches.push(batch);
          await withProtocolMarkers(database.psqlArgs, batch.id, async mark => {
            for (const page of pages) {
              signal?.throwIfAborted();
              await mark(batch.requests * 2);
              if (incompleteRequest((await page()).outcome)) throw new Error('Incomplete protocol evidence request');
              await mark(batch.requests * 2 + 1);
              batch.requests++;
            }
          });
          const finishedAt = performance.now();
          batch.raw = await containerLogs(database.db, since);
          if (window) assertSessionWindow(window, finishedAt);
          const measured = protocolRequestCounts(batch.raw, batch.id, pages.length, database.name, roles.observer, role, refill);
          if (!measured) throw new Error('Missing or unparseable per-request protocol evidence');
          steps.push(...measured);
        });
      } catch (error) {
        reason = error instanceof Error && !('stderr' in error) ? error.message : 'Protocol evidence capture failed';
      }
      const counts = !reason && steps.length === expected ? steps : null;
      evidence.push(counts);
      save(name, { requests: batches.reduce((sum, batch) => sum + batch.requests, 0), expected, counts, reason,
        batches, timeOriginMs: performance.timeOrigin });
      signal?.throwIfAborted();
    }
    return evidence;
  });
}
