import { parseArgs } from 'node:util';
import type { Mode } from '../harness-core/stages.ts';
import { diagnosticSelection } from './diagnostic-mode.ts';
import { plan, rehearsalPlan, rehearsalSteps, steps, type Plan } from './plan.ts';
import { breakdownApp, breakdownPatch } from './breakdown-plan.ts';

export function parseRunArgs(args?: string[]) {
  return parseArgs({ args, tokens: true, options: { commit: { type: 'string' }, image: { type: 'string' },
    out: { type: 'string' }, smoke: { type: 'boolean' }, rehearsal: { type: 'boolean' }, diagnostic: { type: 'boolean' },
    sizes: { type: 'string' }, round: { type: 'string' }, 'read-lanes': { type: 'string' }, 'send-rate': { type: 'string' },
    'arm-ref': { type: 'string' }, 'breakdown-1321': { type: 'boolean' }, 'harness-sha': { type: 'string' } } });
}

function breakdownSelection(values: ReturnType<typeof parseRunArgs>['values']) {
  if (!values['breakdown-1321']) {
    if (values['harness-sha'] !== undefined) throw new Error('--harness-sha requires --breakdown-1321');
    return undefined;
  }
  if (!values['harness-sha'] || Object.keys(values).some(key => !['out', 'breakdown-1321', 'harness-sha'].includes(key)))
    throw new Error('--breakdown-1321 requires --harness-sha and fixes the app, load and both D-100 round-1 arms');
  const p = plan(false);
  return { breakdown: true as const, commit: breakdownApp, plan: p, readLanes: 'all' as const,
    readTimingSampleEvery: null, splitPools: true, patch: breakdownPatch, sendBreakdown: undefined, armRef: undefined, sendRate: p.sendRate,
    steps: steps(p).filter(step => step.part === 'D' && step.size === 100 && step.round === 1) };
}

// Without --smoke or --rehearsal, select every recorded step, or the DIAGNOSTIC selection.
export function selectRun(values: ReturnType<typeof parseRunArgs>['values']) {
  if (values.smoke && values.rehearsal) throw new Error('Pass at most one of --smoke and --rehearsal');
  const mode: Mode = values.smoke ? 'smoke' : values.rehearsal ? 'rehearsal' : 'recorded';
  const selection = breakdownSelection(values) ?? diagnosticSelection(values);
  const p: Plan = selection?.plan ?? (mode === 'rehearsal' ? rehearsalPlan() : plan(mode === 'smoke'));
  const orderedSteps = selection?.steps ?? (p.rehearsal ? rehearsalSteps(p) : steps(p));
  return { mode, selection, p, orderedSteps };
}
