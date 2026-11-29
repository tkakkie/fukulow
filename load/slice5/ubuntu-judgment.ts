import { commits, type Arm, type ArmCommits } from './config.ts';

// The unchanged A, B and D judges expect their original pin labels. Validate each
// full Ubuntu SHA before adapting it in memory. Persisted results keep the actual SHA.
export function judgeIdentity<T extends { arm: Arm; commit: string }>(run: T, pins?: ArmCommits, labels: ArmCommits = commits): T {
  if (!pins) return run;
  return { ...run, commit: run.commit === pins[run.arm] ? labels[run.arm] : '' };
}

export function ubuntuArmPinsDiffer(actual: Record<string, string> | undefined,
  runs: readonly { arm: Arm; commit: string }[], pins: ArmCommits): boolean {
  return !actual || Object.keys(actual).length !== 2 || actual.A !== pins.A || actual.B !== pins.B
    || runs.some(run => run.commit !== pins[run.arm] || !pins[run.arm]);
}

export function ubuntuStopFaults(faults: string[]): string[] {
  return faults.filter(fault => /: (setup|result)-failure: /.test(fault));
}
