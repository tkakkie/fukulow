import type { Arm } from './config.ts';
import type { RecordEvidence, ReplayArm } from './replay-calibration.ts';
import type { Result } from './replay-results.ts';
import { runReplaySuite } from './replay-runner.ts';
import type { replayPoints } from './replay-schedule.ts';

type Verdict = 'PASS' | 'FAIL' | 'INVALID';
type WithReplayArm = (arm: Arm, point: typeof replayPoints[number], run: (input: ReplayArm) => Promise<Result[]>) => Promise<Result[]>;

export async function runFormal(go: string, withReplayArm: WithReplayArm, reclaim: (arm: Arm) => Promise<Verdict>,
  save: RecordEvidence, signal: AbortSignal, issues: string[]) {
  let replay: Verdict = 'INVALID';
  try {
    const result = await runReplaySuite((point, run) =>
      withReplayArm('B', point, B => withReplayArm('A', point, A => run({ A, B }))),
    (name, value) => save(name, name === 'results' ? { ...(value as object), go } : value), signal);
    replay = result.status;
  } catch (error) {
    issues.push('replay: ' + (error instanceof Error && !('stderr' in error) ? error.message : 'Replay command failed'));
  }
  const reclaimStatus = { B: await reclaim('B'), A: await reclaim('A') };
  const verdicts = [replay, reclaimStatus.B, reclaimStatus.A];
  const status = issues.length || verdicts.includes('INVALID') ? 'INVALID' : verdicts.includes('FAIL') ? 'FAIL' : 'PASS';
  save('formal', { status, go, replay, reclaim: reclaimStatus, issues });
  return status;
}
