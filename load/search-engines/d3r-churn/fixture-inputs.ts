import { createHash } from 'node:crypto';
import { readSource, sources } from '../d3r/path.ts';
import { hash } from '../manifest.ts';
import { base, full, sourceCommit } from './design.ts';
import { postgres } from './postgres-settings.ts';

const generator = 'load/search-engines/seed.ts';
export const roleFiles = ['deploy/init-db-roles.sh', 'deploy/db-roles.sql', 'deploy/db-role-settings.sql', 'deploy/db-grants.sql'];
export const fixtureSourceFiles = [
  'load/search-engines/d3r-churn/fixture.ts',
  'load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/path.ts', 'load/search-engines/d3r/rls.ts',
  sources.engine, 'server/tests/auth.rs', ...roleFiles,
];

export function migrationInputs() {
  return base.migrations.map(path => ({
    path, sha384: createHash('sha384').update(readSource(path)).digest('hex'),
  }));
}

export function fixtureInputs(rows: number, image: string) {
  return {
    rows, seed: full.seed, productCommit: sourceCommit,
    postgres: {image, serverVersion: postgres.serverVersion},
    generatorHash: hash(readSource(generator)),
    migrations: migrationInputs(),
    sourceHashes: fixtureSourceFiles.map(path => ({path, sha256: hash(readSource(path))})),
  };
}
export type FixtureInputs = ReturnType<typeof fixtureInputs>;
