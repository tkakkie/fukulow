import type { Arm } from './config.ts';
import type { OpenHost } from './host-profile.ts';
import type { RecordEvidence, ReplayArm } from './replay-calibration.ts';
import type { Result } from './replay-results.ts';
import { runReplaySuite } from './replay-runner.ts';
import type { replayPoints } from './replay-schedule.ts';

export type Verdict = 'PASS' | 'FAIL' | 'INVALID';
export type FormalSuite = 'P-R6' | 'P-R3';
type WithReplayArm = (arm: Arm, point: typeof replayPoints[number], run: (input: ReplayArm) => Promise<Result[]>) => Promise<Result[]>;

const combine = (issues: string[], ...verdicts: Verdict[]): Verdict =>
  issues.length || verdicts.includes('INVALID') ? 'INVALID' : verdicts.includes('FAIL') ? 'FAIL' : 'PASS';

export async function runFormalReplay(go: string, withReplayArm: WithReplayArm,
  save: RecordEvidence, signal: AbortSignal, issues: string[], openHost: OpenHost) {
  const suite = 'P-R6';
  let replay: Verdict = 'INVALID';
  try {
    const result = await runReplaySuite((point, run) =>
      withReplayArm('B', point, B => withReplayArm('A', point, A => run({ A, B }))),
    (name, value) => save(name, name === 'results' ? { ...(value as object), suite, go } : value), openHost, signal);
    replay = result.status;
  } catch (error) {
    issues.push('replay: ' + (error instanceof Error && !('stderr' in error) ? error.message : 'Replay command failed'));
  }
  const status = combine(issues, replay);
  save('formal', { status, suite, go, replay, issues });
  return status;
}

export async function runFormalWrites(go: string, run: (arm: Arm) => Promise<Verdict>,
  judgeLatency: () => Verdict, save: RecordEvidence, issues: string[]) {
  const suite = 'P-R3';
  const reclaim = { B: await run('B'), A: await run('A') };
  const latency = judgeLatency();
  const status = combine(issues, reclaim.B, reclaim.A, latency);
  save('formal', { status, suite, go, reclaim, latency, issues });
  return status;
}
