import type { CControl } from './c-control.ts';
import { planGate } from './c-plans.ts';
import type { PlanFlag } from './plans.ts';

export type RecordFailure = (reason: string, evidence: unknown) => never;

export function recordFailure(control: CControl, save: (evidence: unknown) => void): RecordFailure {
  return (reason, evidence) => {
    control.validFailure(reason);
    save({ reason, evidence });
    const error = new Error(reason);
    control.abort(error);
    throw error;
  };
}

export function stopOnPlanFailure(fail: RecordFailure, flags: PlanFlag[], evidence: unknown) {
  const decision = planGate(flags);
  if (decision.verdict === 'fail') {
    const details = flags.filter(flag => flag.kind !== 'temp-io').map(flag => `${flag.node}: ${flag.detail}`);
    fail(`${decision.reason} (${details.join(', ')})`, evidence);
  }
}
