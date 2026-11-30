import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { f2Base, f2Migration, f2Sources } from './f2-arm.ts';
import { preA3, pref2Migrations } from './migration-rehearsal-plan.ts';

export function rehearsalSources(root: string, smoke: boolean) {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL',
  });
  // Use the F2 arm's inventory and ancestry checks without its send-diagnostic clean-worktree gate.
  const source = f2Sources(root, git, true, undefined);
  const prefix = 'server/migrations/';
  const version = git('rev-parse', preA3 + '^{commit}').trim();
  const delta = git('diff', '--name-status', '--no-renames', version, f2Base, '--', prefix).trim();
  if (delta !== pref2Migrations.map(name => `A\t${prefix}${name}`).join('\n')) {
    throw new Error(`unexpected pre-F2 migration diff: ${delta}`);
  }
  const read = (commit: string, path: string) => git('show', `${commit}:${path}`);
  if (!smoke && !source.migration.equals(Buffer.from(read(source.commit, prefix + f2Migration)))) {
    throw new Error('F2 migration differs from its checked-out commit');
  }
  const pinned = (commit: string, names: readonly string[]) => names.map(name => ({
    name, sql: read(commit, prefix + name),
  }));
  const baseMigrations = git('ls-tree', '--name-only', version + ':server/migrations').trim().split('\n')
    .filter(name => name.endsWith('.sql')).sort();
  const base = pinned(version, baseMigrations);
  const pref2 = pinned(f2Base, pref2Migrations);
  const roles = read(version, 'deploy/db-roles.sql');
  const grants = read(version, 'deploy/db-grants.sql');
  const hashes = Object.fromEntries([...base, ...pref2].map(({ name, sql }) =>
    [prefix + name, createHash('sha256').update(sql).digest('hex')]));
  return { version, base, pref2, roles, grants, forward: source.migration.toString('utf8'),
    provenance: { head: source.commit, preA3: version, preF2: source.base, hashes: { ...hashes, ...source.hashes } } };
}
