import { classification, runOrder } from '../../sql-probes/515-send/config.ts';
import { maintenance } from './relation-wal.ts';

export const walFlags = {
  'wal-breakdown': { type: 'boolean' },
  'without-maintenance': { type: 'boolean' },
  'w1-fixture': { type: 'string' },
  'rebuild-index': { type: 'string' },
  'dry-run': { type: 'boolean' },
} as const;

type Values = { [K in keyof typeof walFlags]?: (typeof walFlags)[K]['type'] extends 'boolean' ? boolean : string };
export function walOptions(values: Values) {
  const { 'wal-breakdown': breakdown = false, 'without-maintenance': withoutMaintenance = false,
    'w1-fixture': w1Fixture, 'rebuild-index': rebuildFixture, 'dry-run': dryRun = false } = values;
  if (!breakdown && (withoutMaintenance || w1Fixture !== undefined || rebuildFixture !== undefined || dryRun))
    throw new Error('Use --wal-breakdown with #621 options');
  if (withoutMaintenance !== Boolean(w1Fixture?.trim()) || (w1Fixture !== undefined && !w1Fixture.trim()))
    throw new Error('--without-maintenance requires --w1-fixture and vice versa');
  if (rebuildFixture !== undefined && !rebuildFixture.trim())
    throw new Error('--rebuild-index requires a #689 fixture dump');
  return { breakdown, withoutMaintenance, w1Fixture, rebuildFixture, dryRun };
}

export function walOrder(withoutMaintenance: boolean) {
  return runOrder(['R']).flatMap(({ body, arm }, i) => {
    const baseline = { body, arm, id: `${body}-R`, withoutMaintenance: false };
    if (!withoutMaintenance) return [baseline];
    const comparison = { body, arm, id: `${body}-R-without-maintenance`, withoutMaintenance: true };
    return i % 2 === 0 ? [baseline, comparison] : [comparison, baseline];
  });
}

export function prepareWalArm(sql: (statement: string) => string, withoutMaintenance: boolean) {
  if (withoutMaintenance) sql(`DROP INDEX ${maintenance};`);
}

export function walDryRun(options: ReturnType<typeof walOptions>) {
  return {
    classification, evidence: false, dryRun: true,
    order: walOrder(options.withoutMaintenance),
    w1Check: Boolean(options.w1Fixture), rebuildIndex: Boolean(options.rebuildFixture),
  };
}
