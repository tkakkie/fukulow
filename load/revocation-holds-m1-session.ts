// Executes each fixed M1 slot once, with only the registered pre-sampling setup retry.
import type { HoldsRun } from './revocation-holds-judgment.ts';
import { m1Id, m1Plan, type M1Cell, type M1Slot } from './revocation-holds-m1-plan.ts';
import { m1Report, m1RunResult, type M1Result } from './revocation-holds-m1-report.ts';
import { M1PoolStopped } from './revocation-holds-m1-stop.ts';
import { setupQueue } from './revocation-holds-plan.ts';
import { SetupAbort } from './revocation-holds-setup.ts';

type Runner = {
  measure: (slot: M1Slot, id: string, markSampled: () => void) => Promise<HoldsRun>;
  requireClaim: () => void;
  interrupted: () => boolean;
  progress: (summary: M1Progress) => void;
};

type M1Progress = { runs: M1Result[]; setupAborts: { id: string; message: string }[]; stopped?: string };

export async function runM1Session(rehearsalBlock: boolean, runner: Runner) {
  const queue = setupQueue(m1Plan(rehearsalBlock), m1Id);
  const stoppedCells = new Set<M1Cell>();
  const setupAborts: M1Progress['setupAborts'] = [];
  let runs: M1Result[] = [];
  let stopped: string | undefined;
  const requireClaim = () => {
    try {
      runner.requireClaim();
      return true;
    } catch (error) {
      stopped = (error as Error).message;
      runs = runs.map(run => ({ ...run, status: 'INVALID', invalidReasons: [stopped!] }));
      return false;
    }
  };
  for (const { run: slot, id } of queue.attempts()) {
    if (stoppedCells.has(slot.cell)) continue;
    if (runner.interrupted() || !requireClaim()) break;
    let sampled = false;
    try {
      const result = m1RunResult(slot, id, await runner.measure(slot, id, () => { sampled = true; }));
      runs.push(result);
      if (result.status === 'STOPPED') stoppedCells.add(slot.cell);
    } catch (error) {
      if (!sampled && error instanceof SetupAbort) {
        setupAborts.push({ id, message: error.message });
        if (!queue.abort()) stopped = `two consecutive setup aborts for ${m1Id(slot)}`;
      } else if (error instanceof M1PoolStopped) {
        stoppedCells.add(slot.cell);
        runs.push({ ...slot, id, status: 'STOPPED', stop: error.stop, readouts: error.readouts, baselineContradiction: slot.arm === 9 });
      } else {
        runs.push({ ...slot, id, status: 'INVALID', invalidReasons: [`run did not complete: ${(error as Error).message}`] });
      }
    }
    runner.progress({ runs, setupAborts, stopped });
    if (stopped) break;
  }
  requireClaim();
  if (runner.interrupted()) stopped ??= 'measurement interrupted';
  return { ...m1Report(runs, rehearsalBlock), setupAborts, stopped };
}
