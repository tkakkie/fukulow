import { parseArgs } from 'node:util';
import { cMatrix } from './c-fixture.ts';

export function cOptions(argv: string[]) {
  const { values: args } = parseArgs({ args: argv, options: {
    full: { type: 'boolean' }, rehearsal: { type: 'boolean' }, tiny: { type: 'boolean' }, estimate: { type: 'boolean' },
    'plan-only': { type: 'boolean' }, revision: { type: 'string' }, out: { type: 'string' },
    extend: { type: 'string' }, points: { type: 'string' },
  } });
  const planOnly = args['plan-only'] === true;
  if ([args.full, args.rehearsal, args.estimate || planOnly, args.extend !== undefined].filter(Boolean).length !== 1
      || args.tiny && !args.rehearsal || Boolean(args.extend) !== Boolean(args.points)) {
    throw new Error('choose --estimate [--plan-only], --plan-only, --rehearsal [--tiny], --full, or --extend DIR --points ID[,ID...]');
  }
  if (planOnly && (args.points !== undefined || args.estimate && (args.revision !== undefined || args.out !== undefined))) {
    throw new Error('--plan-only uses the complete matrix; --estimate --plan-only takes no run arguments');
  }
  if (planOnly && !args.estimate && (!/^[0-9a-f]{40}$/.test(args.revision ?? '') || !args.out?.trim())) {
    throw new Error('--plan-only requires --revision SHA (40 lowercase hex characters) and --out DIR');
  }
  const rehearsal = args.rehearsal === true;
  return { args, planOnly, rehearsal, points: cMatrix(rehearsal, args.tiny) };
}
