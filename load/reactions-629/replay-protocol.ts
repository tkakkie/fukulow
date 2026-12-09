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
import { withSerialReplayPages, type SerialPage } from './replay-traffic.ts';
import { incompleteRequest } from './requests.ts';
import { roles } from './runner-stack.ts';
import { assertSessionWindow, nextSessionWindow, waitForSessionWindow, type SessionWindow } from './session-window.ts';
import { sessionRecheckCalls } from './statement-bindings.ts';
import { readStatementObservation } from './statement-observer.ts';

type ProtocolBatch = {
  id: string;
  firstRequest: number;
  requests: number;
  expected: number;
  counts: ProtocolSteps[] | null;
  reason?: string;
  raw?: string;
  window?: SessionWindow;
};

function captureFailure(error: unknown) {
  return (error instanceof Error && !('stderr' in error) && error.message) || 'Protocol evidence capture failed';
}

export async function collectProtocolBatches(expected: number,
  visit: (capture: (pages: readonly SerialPage[]) => Promise<void>) => Promise<void>,
  capture: (batch: ProtocolBatch, pages: readonly SerialPage[]) => Promise<void>, signal?: AbortSignal) {
  const batches: ProtocolBatch[] = [];
  let firstRequest = 0;
  let reason: string | undefined;
  try {
    await visit(async pages => {
      signal?.throwIfAborted();
      const batch: ProtocolBatch = { id: randomUUID(), firstRequest, requests: 0, expected: pages.length, counts: null };
      firstRequest += pages.length;
      batches.push(batch);
      try {
        await capture(batch, pages);
      } catch (error) {
        batch.reason = captureFailure(error);
        // A failed request can leave a subscription open on the reused socket.
        if (batch.requests !== batch.expected) throw error;
      }
      signal?.throwIfAborted();
    });
  } catch (error) {
    reason = captureFailure(error);
  }
  const requests = batches.reduce((sum, batch) => sum + batch.requests, 0);
  const complete = !reason && !signal?.aborted && firstRequest === expected && requests === expected &&
    batches.every(batch => !batch.reason && batch.requests === batch.expected && batch.counts?.length === batch.expected);
  if (!complete && !reason) reason = 'Incomplete protocol batches';
  return { requests, expected, counts: complete ? batches.flatMap(batch => batch.counts ?? []) : null, reason, batches };
}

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
      let window: SessionWindow | undefined;
      const result = await collectProtocolBatches(expected,
        visit => withSerialReplayPages(stack, arm, fixture, unit, cohort, visit), async (batch, pages) => {
          if (unit.surface === 'websocket') {
            if (!window || window.closeAt - performance.now() < config.replay.websocketSchedule.protocolBatchReserveMs)
              window = await nextSessionWindow(calls, signal);
            batch.window = window;
            await waitForSessionWindow(window, signal);
          }
          const since = database.sql(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');`);
          let finishedAt: number;
          try {
            await withProtocolMarkers(database.psqlArgs, batch.id, async mark => {
              for (const [index, page] of pages.entries()) {
                signal?.throwIfAborted();
                await mark(index * 2);
                if (incompleteRequest((await page()).outcome)) {
                  throw new Error(`Incomplete protocol evidence request at batch offset ${index}`);
                }
                await mark(index * 2 + 1);
                batch.requests++;
              }
            });
            finishedAt = performance.now();
          } finally {
            batch.raw = await containerLogs(database.db, since);
          }
          batch.counts = protocolRequestCounts(batch.raw, batch.id, pages.length, database.name, roles.observer, role, refill);
          if (window) assertSessionWindow(window, finishedAt);
          if (!batch.counts) throw new Error('Missing or unparseable per-request protocol evidence');
        }, signal);
      evidence.push(result.counts);
      save(name, { ...result, timeOriginMs: performance.timeOrigin });
      signal?.throwIfAborted();
    }
    return evidence;
  });
}
