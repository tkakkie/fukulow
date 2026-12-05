import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

export type Scale = 'full' | 'small';
export const usage = 'Usage: node load/diag-621/w1-fixture/run.ts --out DIR [--scale full|small] [--dry-run]';

export function parseFixtureArgs(args: string[]): { out: string; scale: Scale; dryRun: boolean } {
  const { values } = parseArgs({ args, options: {
    out: { type: 'string' },
    scale: { type: 'string', default: 'full' },
    'dry-run': { type: 'boolean' },
  } });
  if (!values.out?.trim()) throw new Error('--out DIR is required');
  if (values.scale !== 'full' && values.scale !== 'small') throw new Error('--scale must be full or small');
  return { out: resolve(values.out), scale: values.scale, dryRun: values['dry-run'] === true };
}
