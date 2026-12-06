import type { PageRead } from './http-replay.ts';
import type { ReplayArm, RecordEvidence, runPreflight } from './replay-calibration.ts';
import type { ReplayUnit } from './replay-schedule.ts';
import { withReplayTraffic } from './replay-traffic.ts';
import { config } from './config.ts';
import { judgeMaintenance } from './maintenance.ts';
import { containerLogs, maintenanceIntervals } from './maintenance-log.ts';
import { refillProbe } from './refill-probe.ts';
import { authorizedExplain } from './authorized-explain.ts';
import { judgeRequests } from './requests.ts';
import type { SnapshotRead } from './statement-observer.ts';

type Preflight = Awaited<ReturnType<typeof runPreflight>>;

export async function timedBlock(input: ReplayArm, unit: ReplayUnit, cohort: number, preflight: Preflight, save: RecordEvidence) {
  const { arm, stack, fixture } = input;
  const { readers, discardedWarmupsPerReaderPerBlock: warmups, timedRequestsPerBlock: count } = config.replay;
  return withReplayTraffic(stack, arm, fixture, unit, cohort, async traffic => {
    const isRefill = unit.surface === 'shared-refill';
    const warm = await traffic(isRefill ? readers * warmups : warmups, 0, false);
    if (judgeRequests(warm.map(page => page.outcome)).status !== 'PASS') throw new Error('Incomplete replay warm-up');
    const refill = isRefill ? refillProbe(stack, arm, fixture, unit.page(0, warmups)) : null;
    save('explain', refill ? refill.explain() : authorizedExplain(input, unit.page(0, warmups)));
    let before: SnapshotRead | undefined, after: SnapshotRead | undefined;
    let startMs = NaN, endMs = NaN;
    const begin = () => { before = preflight.before(unit.surface, {}); startMs = Date.now(); };
    const end = () => { endMs = Date.now(); after = preflight.after({}); };
    let samples: PageRead[];
    if (refill) {
      const result = await refill.benchmark(count, begin, end);
      save('pgbench', result);
      const probe = refill.probe();
      save('refill-validation-probe', probe);
      // pgbench exposes timings and SQL errors, but not returned rows.
      samples = result.ms.map(ms => ({
        outcome: { ...probe.outcome, positions: [] },
        positions: [], ms,
      }));
    } else {
      begin();
      samples = await traffic(count / readers, warmups, true);
      end();
    }
    const rawLog = await containerLogs(stack.db);
    const intervals = maintenanceIntervals(rawLog);
    const bounds = { startMs: before?.atMs ?? NaN, endMs: after?.atMs ?? NaN };
    const maintenance = judgeMaintenance(unit.surface, bounds,
      intervals && after?.activeMaintenance ? [...intervals, ...after.activeMaintenance] : null);
    const statements = preflight.judge(unit.surface, samples.length, before!, after!);
    const requests = judgeRequests(samples.map(page => page.outcome));
    save('samples', samples);
    save('bracket', { startMs, endMs, before, after, maintenance, statements, requests });
    save('postgres-log', rawLog);
    return { requests, maintenance, statements, samples };
  });
}

export type BlockResult = Awaited<ReturnType<typeof timedBlock>>;
