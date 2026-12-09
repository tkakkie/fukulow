import { classification, runOrder } from '../../sql-probes/515-send/config.ts';
import { maintenance } from './relation-wal.ts';

export const walFlags = {
  'wal-breakdown': { type: 'boolean' },
  'without-maintenance': { type: 'boolean' },
  'w1-fixture': { type: 'string' },
  'rebuild-index': { type: 'string' },
  'rebuild-only': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
} as const;

type Values = { [K in keyof typeof walFlags]?: (typeof walFlags)[K]['type'] extends 'boolean' ? boolean : string };
export function walOptions(values: Values) {
  const { 'wal-breakdown': breakdown = false, 'without-maintenance': withoutMaintenance = false,
    'w1-fixture': w1Fixture, 'rebuild-index': rebuildFixture, 'rebuild-only': rebuildOnly = false,
    'dry-run': dryRun = false } = values;
  if (!breakdown && (withoutMaintenance || w1Fixture !== undefined || rebuildFixture !== undefined || rebuildOnly || dryRun))
    throw new Error('Use --wal-breakdown with #621 options');
  if (rebuildOnly && (withoutMaintenance || w1Fixture !== undefined))
    throw new Error('--rebuild-only rejects --without-maintenance and --w1-fixture');
  if (rebuildOnly && rebuildFixture === undefined)
    throw new Error('--rebuild-only requires --rebuild-index');
  if (withoutMaintenance !== Boolean(w1Fixture?.trim()) || (w1Fixture !== undefined && !w1Fixture.trim()))
    throw new Error('--without-maintenance requires --w1-fixture and vice versa');
  if (rebuildFixture !== undefined && !rebuildFixture.trim())
    throw new Error('--rebuild-index requires a synthetic fixture dump (e.g. W1 fixture.dump)');
  return { breakdown, withoutMaintenance, w1Fixture, rebuildFixture, rebuildOnly, dryRun };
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
  if (options.rebuildOnly) return {
    classification, evidence: false, dryRun: true, rebuildOnly: true,
    order: [
      'Check launcher and host preflight',
      'Fingerprint the W1 fixture dump and validate its sidecars',
      'Check the R PostgreSQL image pin',
      'Start disposable PostgreSQL and restore the fixture',
      'Verify restored rows and index definition, measure the index and set the WAL ceiling',
      'Drop the maintenance index, freeze and analyze the term table, then checkpoint',
      'Check PGDATA free space',
      'Start the 250 ms sampler and record pre-build counters',
      'Mark and run plain CREATE INDEX',
      'Record post-build counters and stop the sampler',
      'Write rebuild-index.json',
      'Remove the PostgreSQL container and volume',
      'Check the host and write status.json',
    ],
  };
  return {
    classification, evidence: false, dryRun: true,
    order: walOrder(options.withoutMaintenance),
    w1Check: Boolean(options.w1Fixture), rebuildIndex: Boolean(options.rebuildFixture),
  };
}
