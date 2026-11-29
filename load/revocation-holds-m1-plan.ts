// Fixed #668 M1 arm slots, in execution order.
import type { PlannedRun } from './revocation-holds-plan.ts';

export type M1Cell = 'H2048' | 'Hcap';
export type M1Step = 12 | 15;
export type M1Slot = Extract<PlannedRun, { kind: 'fault' }> & {
  cell: M1Cell; step: M1Step; arm: 9 | M1Step;
};
export const M1_CELLS = ['H2048', 'Hcap'] as const;
export const M1_STEPS = [12, 15] as const;
export const M1_OBSERVE_MS = 60_000;
export const m1Id = (slot: M1Slot) => `m1-${slot.step}-${slot.cell}-${slot.duration}-b${slot.repeat}-p${slot.arm}`;

export function m1Plan(rehearsalBlock: boolean): M1Slot[] {
  return M1_STEPS.flatMap(step => [1, 2, 3].flatMap(repeat => {
    if (rehearsalBlock && (step !== 12 || repeat !== 1)) return [];
    const cells = repeat === 2 ? ['Hcap', 'H2048'] as const : M1_CELLS;
    return cells.flatMap((cell, index) => {
      const arms = index === 0 ? [9, step] as const : [step, 9] as const;
      return arms.map(arm => ({ step, repeat, cell, arm, kind: 'fault', duration: cell === 'H2048' ? 'short' : 'long' }));
    });
  }));
}

export function m1Options(args: readonly string[], rehearsal: boolean, e6ObserveMs: number, repeats: number) {
  const flags = args.filter(arg => arg === '--m1-steps' || arg.startsWith('--m1-steps='));
  if (!flags.length) return;
  if (!rehearsal || args.some(arg => ['--preflight', '--overhead', '--overhead-summary'].includes(arg))) {
    throw new Error('--m1-steps requires non-scored --rehearsal staging');
  }
  if (flags.length !== 1 || flags[0] !== '--m1-steps' || args[args.indexOf('--m1-steps') + 1] !== '12,15') {
    throw new Error('--m1-steps accepts exactly 12,15');
  }
  if (args.some(arg => /^--(?:stall-|cells(?:=|$)|durations(?:=|$)|controls(?:=|$))/.test(arg))) {
    throw new Error('--m1-steps uses the fixed M1 fixture, cells, durations and fault-only plan');
  }
  if (repeats !== 1 && repeats !== 3) throw new Error('--m1-steps uses three blocks or --repeats 1 for the rehearsal block');
  if (args.includes('--e6-observe-ms') && e6ObserveMs !== M1_OBSERVE_MS) {
    throw new Error('--m1-steps requires --e6-observe-ms 60000');
  }
  return { rehearsalBlock: repeats === 1 };
}
