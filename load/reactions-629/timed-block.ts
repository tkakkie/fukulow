import type { PageRead } from './http-replay.ts';
import type { ReplayArm, RecordEvidence, runPreflight } from './replay-calibration.ts';
import type { ReplayUnit } from './replay-schedule.ts';
import { withReplayTraffic } from './replay-traffic.ts';
import { config } from './config.ts';
import { judgeBracketMaintenance } from './maintenance.ts';
import { containerLogs, maintenanceIntervals } from './maintenance-log.ts';
import { refillProbe } from './refill-probe.ts';
import { collectRefillEvidence } from './refill-evidence.ts';
import { authorizedExplain } from './authorized-explain.ts';
import { judgeRequests } from './requests.ts';
import type { SnapshotRead } from './statement-observer.ts';

type Preflight = Awaited<ReturnType<typeof runPreflight>>;

export async function timedBlock(input: ReplayArm, unit: ReplayUnit, cohort: number, preflight: Preflight, save: RecordEvidence) {
  const { arm, stack, fixture } = input;
  const { readers, discardedWarmupsPerReaderPerBlock: warmups, timedRequestsPerBlock: count } = config.replay;
  return withReplayTraffic(stack, arm, fixture, unit, cohort, async traffic => {
    const isRefill = unit.surface === 'shared-refill';
    // Shared refill uses one fixed cursor per unit in the preregistered schedule.
    const refill = isRefill ? refillProbe(stack, arm, fixture, unit.page(0, warmups)) : null;
    const prepare = async () => {
      const warm = await traffic(isRefill ? readers * warmups : warmups, 0, false);
      if (judgeRequests(warm.map(page => page.outcome)).status !== 'PASS') throw new Error('Incomplete replay warm-up');
      save('explain', refill ? refill.explain() : authorizedExplain(input, unit.page(0, warmups)));
    };
    let before: SnapshotRead | undefined, after: SnapshotRead | undefined;
    let startMs = NaN, endMs = NaN;
    const begin = () => { before = preflight.before(unit.surface, {}); startMs = Date.now(); };
    const end = () => { endMs = Date.now(); after = preflight.after({}); };
    let samples: (PageRead | { ms: number; outcome?: never; positions?: never })[];
    let requests: Awaited<ReturnType<typeof collectRefillEvidence>>['requests'];
    if (refill) {
      ({ samples, requests } = await collectRefillEvidence(refill, async () => {
        await prepare();
        return refill.benchmark(count, begin, end);
      }, count, save));
    } else {
      await prepare();
      begin();
      const pages = await traffic(count / readers, warmups, true);
      end();
      samples = pages;
      requests = judgeRequests(pages.map(page => page.outcome));
    }
    const rawLog = await containerLogs(stack.db);
    const maintenance = judgeBracketMaintenance(unit.surface, maintenanceIntervals(rawLog), before, after);
    const statements = before && after ? preflight.judge(unit.surface, samples.length, before, after)
      : { status: 'INVALID' as const, reason: 'timed bracket did not run' };
    save('samples', samples);
    save('bracket', { startMs, endMs, before, after, maintenance, statements, requests });
    save('postgres-log', rawLog);
    return { requests, maintenance, statements, samples };
  });
}

export type BlockResult = Awaited<ReturnType<typeof timedBlock>>;
