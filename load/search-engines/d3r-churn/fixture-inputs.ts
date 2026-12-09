import { createHash } from 'node:crypto';
import { readSource } from '../d3r/path.ts';
import { sources } from './product-search.ts';
import { pinnedSource, productMigrations } from './product.ts';
import { hash } from '../manifest.ts';
import { full, sourceCommit } from './design.ts';
import { postgres } from './postgres-settings.ts';

const generator = 'load/search-engines/seed.ts';
export const roleFiles = ['deploy/init-db-roles.sh', 'deploy/db-roles.sql', 'deploy/db-role-settings.sql', 'deploy/db-grants.sql'];
export const authFixtureSources = {
  password: 'server/tests/auth/support.rs',
  passwordHash: 'server/tests/auth/credentials.rs',
};
export const fixtureSourceFiles = [
  'load/search-engines/d3r-churn/fixture.ts',
  'load/search-engines/d3r-churn/backfill.ts', 'load/search-engines/d3r/backfill.ts', 'load/search-engines/d3r/path.ts', 'load/search-engines/d3r/rls.ts',
  sources.engine, ...Object.values(authFixtureSources), ...roleFiles,
];

export function migrationInputs() {
  return productMigrations().map(path => ({
    path, sha384: createHash('sha384').update(pinnedSource(path)).digest('hex'),
  }));
}

export function fixtureInputs(rows: number, image: string) {
  return {
    rows, seed: full.seed, productCommit: sourceCommit,
    postgres: {image, serverVersion: postgres.serverVersion},
    generatorHash: hash(readSource(generator)),
    migrations: migrationInputs(),
    sourceHashes: fixtureSourceFiles.map(path => ({path, sha256: hash(path.startsWith('load/') ? readSource(path) : pinnedSource(path))})),
  };
}
export type FixtureInputs = ReturnType<typeof fixtureInputs>;
