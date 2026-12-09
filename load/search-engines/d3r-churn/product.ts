import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { command } from '../bench.ts';

export const sourceCommit = '76a136291a3d351f77e83c29522f643072321179';
const checkout = fileURLToPath(new URL('../../../', import.meta.url));
export const git = (...args: string[]) => command('git', ['-C', checkout, ...args]);

// Read from the same tree as the app image, including files absent from the harness checkout.
const sources = new Map<string, string>();
export function pinnedSource(path: string) {
  const existing = sources.get(path);
  if (existing !== undefined) return existing;
  const text = execFileSync('git', ['-C', checkout, 'show', `${sourceCommit}:${path}`],
    {encoding: 'utf8', timeout: 10_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  sources.set(path, text);
  return text;
}

export function productMigrations() {
  return git('ls-tree', '-r', '--name-only', sourceCommit, 'server/migrations').split('\n').filter(path => path.endsWith('.sql'));
}
