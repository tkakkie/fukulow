import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { order, workload as listWorkload } from '../1579-channel-list/options.ts';

export { clients, order } from '../1579-channel-list/options.ts';
// All three modes exercise the fixed D-100 r1 workload. Smoke and rehearsal each run one pair.
export const workload = () => listWorkload('formal');
export const probe = '1580';
export const usage = '(--check [--result FILE] | (--smoke | --rehearsal | --formal) --runs-dir DIR --fill-mutes [--harness-sha SHA] [--perf-helper PATH])';

export function options(args: string[], building = false) {
  const { values } = parseArgs({ args, options: {
    smoke: { type: 'boolean' }, rehearsal: { type: 'boolean' }, formal: { type: 'boolean' },
    'runs-dir': { type: 'string' }, 'harness-sha': { type: 'string' },
    'perf-helper': { type: 'string' }, 'fill-mutes': { type: 'boolean' },
  } });
  const selected = (['smoke', 'rehearsal', 'formal'] as const).filter(mode => values[mode]);
  if (selected.length !== 1) throw new Error('Choose exactly one measurement mode');
  const [mode] = selected;
  const runsDir = values['runs-dir'], harness = values['harness-sha'], helper = values['perf-helper'];
  if (!runsDir || !values['fill-mutes']) throw new Error('Supply --runs-dir and --fill-mutes');
  if ((mode !== 'smoke' || harness !== undefined) && !/^[a-f0-9]{40}$/.test(harness ?? ''))
    throw new Error('Supply the full pinned harness SHA');
  if (!building && mode !== 'smoke' && !helper) throw new Error('Ubuntu runs require --perf-helper');
  return { mode, runsDir: resolve(runsDir), harness, helper: helper && resolve(helper) };
}

export const checkPlan = () => ({ workload: workload(), pairs: order('formal'), rehearsal: order('rehearsal') });
