import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import { containerLogs } from './maintenance-log.ts';
import { protocolRequestCounts, type ProtocolSteps } from './protocol-log.ts';
import { withProtocolLogging } from './protocol-logging.ts';
import { withProtocolMarkers } from './protocol-markers.ts';
import type { RecordEvidence, ReplayArm } from './replay-calibration.ts';
import { replayDatabase } from './replay-database.ts';
import type { ReplayUnit } from './replay-schedule.ts';
import { withSerialReplayPages } from './replay-traffic.ts';
import { incompleteRequest } from './requests.ts';
import { roles } from './runner-stack.ts';

export async function replayProtocol(input: ReplayArm, units: readonly ReplayUnit[], save: RecordEvidence, signal?: AbortSignal) {
  const { stack, arm, fixture } = input;
  const database = replayDatabase(stack, roles.observer, roles.refill, roles.purger);
  return withProtocolLogging(database.sql, async () => {
    const evidence: (ProtocolSteps[] | null)[] = [];
    for (const [index, unit] of units.entries()) {
      signal?.throwIfAborted();
      const id = randomUUID();
      const name = [unit.label, unit.surface, arm, 'protocol'].join('-');
      const refill = unit.surface === 'shared-refill';
      const role = refill ? database.roles.refill : database.roles.api;
      const expected = config.replay.timedRequestsPerBlock;
      let requests = 0;
      let raw: string | undefined;
      let counts: ProtocolSteps[] | null = null;
      let reason: string | undefined;
      try {
        const since = database.sql(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');`);
        await withProtocolMarkers(database.psqlArgs, id, async mark => {
          await withSerialReplayPages(stack, arm, fixture, unit, index * config.replay.blockOrder.length, async read => {
            signal?.throwIfAborted();
            await mark(requests * 2);
            const page = await read();
            if (incompleteRequest(page.outcome)) throw new Error('Incomplete protocol evidence request');
            await mark(requests * 2 + 1);
            requests++;
          });
        });
        raw = await containerLogs(database.db, since);
        counts = requests === expected
          ? protocolRequestCounts(raw, id, expected, database.name, roles.observer, role, refill) : null;
        if (!counts) reason = 'Missing or unparseable per-request protocol evidence';
      } catch (error) {
        signal?.throwIfAborted();
        reason = error instanceof Error && !('stderr' in error) ? error.message : 'Protocol evidence capture failed';
      }
      evidence.push(counts);
      save(name, { id, requests, expected, counts, reason, raw });
    }
    return evidence;
  });
}
