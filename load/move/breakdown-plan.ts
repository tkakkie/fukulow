import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { launcherClaim, workloadLabelValue } from '../slice5/ubuntu-options.ts';
import type { Queue } from '../launcher/queue.ts';
import { stepId, type Step } from './plan.ts';

export const breakdownApp = 'ac55dfd5456b172ec0b135b31fb495d208681362';
export const breakdownPatch = 'load/move/breakdown-1321.patch';
export const breakdownJob = '1321-breakdown';
export const breakdownGo = { quote: '内訳を計測する', date: '2026-12-09' };
export const breakdownPgImage = 'postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42';

export type TimerArm = 'stock' | 'timed';

export function breakdownSchedule(steps: Step[]) {
  // Reverse image order across the two workloads to reduce order bias.
  return steps.flatMap(step => {
    const images: TimerArm[] = step.arm === 'baseline' ? ['stock', 'timed'] : ['timed', 'stock'];
    return images.map(timers => ({ step, timers, id: `${stepId(step)}-${timers}` }));
  });
}

export function breakdownQueue(worktree: string, commit: string, chainDir: string, hostBusy: string): Queue {
  if (![worktree, chainDir, hostBusy].every(isAbsolute) || !/^[0-9a-f]{40}$/.test(commit))
    throw new Error('Use absolute paths and a full harness SHA');
  const out = join(chainDir, 'DIAGNOSTIC-D100');
  return { name: breakdownJob, chainDir, hostBusy, jobs: [{
    name: breakdownJob, issue: 1321, go: breakdownGo, worktree, commit, out,
    command: ['node', 'load/move/run.ts', '--breakdown-1321', '--harness-sha', commit, '--out', out],
    image: breakdownPgImage, minFreeGiB: 40, workloadLabel: workloadLabelValue, thermalSampleSeconds: 5,
  }] };
}

export function verifyBreakdownLaunch(host: NodeJS.Platform, env: NodeJS.ProcessEnv, harnessSha: string, head: string, dirty: string,
  output: string, read = (path: string) => readFileSync(path, 'utf8')) {
  if (host !== 'linux') throw new Error('#1321 breakdown requires the Ubuntu #796 host');
  if (!/^[0-9a-f]{40}$/.test(harnessSha) || head !== harnessSha || dirty !== '')
    throw new Error('#1321 breakdown requires a clean tree at the pinned harness SHA');
  const claim = launcherClaim(env, read);
  if (claim.job !== breakdownJob) throw new Error('#1321 breakdown requires its dedicated launcher job');
  const path = join(output, '..', `${claim.job}-idle.json`);
  const record = JSON.parse(read(path));
  if (record.launchSession !== claim.session) throw new Error('#1321 breakdown requires idle checks from its launcher session');
  return claim;
}
