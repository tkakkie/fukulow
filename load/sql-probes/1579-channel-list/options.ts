import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pairedOrder } from '../519-unread-counts/final-commands.ts';

const modes = ['smoke', 'rehearsal', 'formal'] as const;
export type Mode = typeof modes[number];
export const clients = [1, 4, 8, 16] as const;
export const usage = '(--smoke | --rehearsal | --formal) --base-sha SHA --candidate-sha SHA ' +
  '--runs-dir DIR --fill-descriptions [--harness-sha SHA] [--perf-helper PATH]';

export function options(args: string[], building = false) {
  const { values } = parseArgs({ args, options: {
    smoke: { type: 'boolean' }, rehearsal: { type: 'boolean' }, formal: { type: 'boolean' },
    'base-sha': { type: 'string' }, 'candidate-sha': { type: 'string' }, 'harness-sha': { type: 'string' },
    'runs-dir': { type: 'string' }, 'fill-descriptions': { type: 'boolean' }, 'perf-helper': { type: 'string' },
  } });
  const selected = modes.filter(mode => values[mode]);
  if (selected.length !== 1) throw new Error('Choose exactly one measurement mode');
  const [mode] = selected;
  const base = values['base-sha'], candidate = values['candidate-sha'], harness = values['harness-sha'];
  const fullSha = (value: string | undefined): value is string => /^[a-f0-9]{40}$/.test(value ?? '');
  if (!fullSha(base) || !fullSha(candidate) || base === candidate) throw new Error('Supply two distinct full arm SHAs');
  if ((mode !== 'smoke' || harness !== undefined) && !fullSha(harness)) throw new Error('Supply the full pinned harness SHA');
  const runsDir = values['runs-dir'], helper = values['perf-helper'];
  if (!runsDir || !values['fill-descriptions']) throw new Error('Supply --runs-dir and --fill-descriptions');
  if (!building && mode !== 'smoke' && !helper) throw new Error('Ubuntu runs require --perf-helper');
  return { mode, base, candidate, harness, runsDir: resolve(runsDir), helper: helper && resolve(helper) };
}
export type Options = ReturnType<typeof options>;
export const order = (mode: Mode) => pairedOrder<'base' | 'candidate'>('base', 'candidate', mode === 'formal' ? 3 : 1);
export const workload = (mode: Mode) => mode === 'smoke'
  ? { seconds: 1, sqlPairs: 3, httpWarmups: 2, httpSerial: 5, channels: 4, unreadTopics: 4, members: clients[3] + 1 }
  : { seconds: 30, sqlPairs: 20, httpWarmups: 20, httpSerial: 200, channels: 200, unreadTopics: 108, members: 4000 };
export type Workload = ReturnType<typeof workload>;
