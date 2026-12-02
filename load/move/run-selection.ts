import { parseArgs } from 'node:util';
import type { Mode } from '../harness-core/stages.ts';
import { diagnosticSelection } from './diagnostic-mode.ts';
import { plan, rehearsalPlan, rehearsalSteps, steps, type Plan } from './plan.ts';

export function parseRunArgs(args?: string[]) {
  return parseArgs({ args, tokens: true, options: { commit: { type: 'string' }, image: { type: 'string' },
    out: { type: 'string' }, smoke: { type: 'boolean' }, rehearsal: { type: 'boolean' }, diagnostic: { type: 'boolean' },
    sizes: { type: 'string' }, round: { type: 'string' }, 'read-lanes': { type: 'string' }, 'send-rate': { type: 'string' },
    'arm-ref': { type: 'string' } } });
}

// Without --smoke or --rehearsal, select every recorded step, or the DIAGNOSTIC selection.
export function selectRun(values: ReturnType<typeof parseRunArgs>['values']) {
  if (values.smoke && values.rehearsal) throw new Error('Pass at most one of --smoke and --rehearsal');
  const mode: Mode = values.smoke ? 'smoke' : values.rehearsal ? 'rehearsal' : 'recorded';
  const selection = diagnosticSelection(values);
  const p: Plan = selection?.plan ?? (mode === 'rehearsal' ? rehearsalPlan() : plan(mode === 'smoke'));
  const orderedSteps = selection?.steps ?? (p.rehearsal ? rehearsalSteps(p) : steps(p));
  return { mode, selection, p, orderedSteps };
}
