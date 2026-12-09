import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { countSource, countSql, projectionSources, projectionSql } from './sql.ts';

export const arms = ['eager', 'd'] as const;
export type Arm = typeof arms[number];
export const grantsFile = 'deploy/db-grants.sql';
export const visibilityFile = 'server/src/channels/visibility.rs';
export const readSources = (source?: Parameters<typeof projectionSources>[0]) =>
  [countSource, ...projectionSources(source)].map(file => `server/src/${file}`).concat(visibilityFile);
export const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

export function resolveArm(repo: string, revision: string, destination: string, extraSources: readonly string[] = []) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  const commit = git('rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`).toString().trim();
  const migrations = git('ls-tree', '-rz', '--name-only', commit, '--', 'server/migrations/')
    .toString().split('\0').filter(file => file.endsWith('.sql'));
  if (!migrations.length) throw new Error(`${commit} has no migrations`);
  const files: Record<string, string> = {};
  const sources = readSources(file => git('show', `${commit}:server/src/${file}`).toString('utf8'));
  for (const file of new Set([...migrations, grantsFile, ...sources, ...extraSources])) {
    const bytes = git('show', `${commit}:${file}`);
    const path = join(destination, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: 'wx' });
    files[file] = sha256(bytes);
  }
  return { revision, commit, files };
}

export function pinnedReads(tree: string) {
  const source = (file: string) => readFileSync(join(tree, 'server/src', file), 'utf8');
  return { counts: countSql(source), projection: projectionSql(source) };
}
