import { parseArgs } from 'node:util';
import { cMatrix, pointId } from './c-fixture.ts';
import { rehearsalFull, rehearsalSmall } from './c-rehearsal.ts';

const defaultCapSeconds = 4 * 60 * 60;

export function cOptions(argv: string[]) {
  const { values: args } = parseArgs({ args: argv, options: {
    full: { type: 'boolean' }, rehearsal: { type: 'boolean' }, tiny: { type: 'boolean' }, estimate: { type: 'boolean' },
    'plan-only': { type: 'boolean' }, revision: { type: 'string' }, out: { type: 'string' },
    extend: { type: 'string' }, points: { type: 'string' }, 'rehearsal-evidence': { type: 'string' },
    cost: { type: 'string', multiple: true }, 'cap-seconds': { type: 'string' },
  } });
  const planOnly = args['plan-only'] === true;
  const selectingPoints = args.extend !== undefined || args.points !== undefined;
  if ([args.full, args.rehearsal, args.tiny, args.estimate || planOnly, args.extend !== undefined, args.cost !== undefined].filter(Boolean).length !== 1
      || selectingPoints && (!args.extend?.trim() || !args.points?.trim())) {
    throw new Error('choose --estimate [--plan-only], --plan-only, --rehearsal, --tiny, --full, --extend DIR --points ID[,ID...], or --cost POINT');
  }
  if (planOnly && (args.points !== undefined || args.estimate && (args.revision !== undefined || args.out !== undefined))) {
    throw new Error('--plan-only uses the complete matrix; --estimate --plan-only takes no run arguments');
  }
  if (planOnly && !args.estimate && (!/^[0-9a-f]{40}$/.test(args.revision ?? '') || !args.out?.trim())) {
    throw new Error('--plan-only requires --revision SHA (40 lowercase hex characters) and --out DIR');
  }
  const rehearsal = args.rehearsal === true;
  if (args['rehearsal-evidence'] !== undefined && !args.full) throw new Error('--rehearsal-evidence requires --full');
  const points = rehearsal ? [...rehearsalSmall, ...rehearsalFull] : cMatrix(Boolean(args.tiny), args.tiny);
  const capArg = args['cap-seconds'];
  if (!args.cost) {
    if (capArg !== undefined) throw new Error('--cap-seconds requires --cost');
    return { args, planOnly, rehearsal, points };
  }
  if (!/^[0-9a-f]{40}$/.test(args.revision ?? '') || !args.out?.trim()) {
    throw new Error('--cost requires --revision SHA (40 lowercase hex characters) and --out DIR');
  }
  if (args.cost.length !== 1 || args.points !== undefined) throw new Error('--cost takes exactly one POINT');
  const index = points.findIndex(point => pointId(point) === args.cost?.[0]);
  if (index < 0) throw new Error(`unknown --cost point: ${args.cost[0]}`);
  const capSeconds = capArg === undefined ? defaultCapSeconds : Number(capArg);
  if (capArg !== undefined && !/^\d+$/.test(capArg) || capSeconds < 1 || capSeconds * 1000 > 2 ** 31 - 1) {
    throw new Error('--cap-seconds must be a positive integer within Node timer range');
  }
  return { args, planOnly, rehearsal, points: [points[index]], cost: { point: points[index], index, capSeconds } };
}
