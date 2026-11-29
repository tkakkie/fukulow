import { commits, type Arm, type ArmCommits } from './config.ts';

// The unchanged A, B and D judges expect their original pin labels. Validate each
// full Ubuntu SHA before adapting it in memory. Persisted results keep the actual SHA.
export function judgeIdentity<T extends { arm: Arm; commit: string }>(run: T, pins?: ArmCommits, labels: ArmCommits = commits): T {
  if (!pins) return run;
  return { ...run, commit: run.commit === pins[run.arm] ? labels[run.arm] : '' };
}
