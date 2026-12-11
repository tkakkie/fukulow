import { readFileSync, writeFileSync } from 'node:fs';
import { checked, type Executor } from './dms-formal-exec.ts';

export type PoolLayout = 'single' | 'split';
export const poolLayoutManifest = 'pool-layout.json';
const splitPoolSource = 'server/src/database/pool/split.rs';

export function isPoolLayout(value: unknown): value is PoolLayout {
  return value === 'single' || value === 'split';
}

async function derivePoolLayout(exec: Executor, source: string, sha: string): Promise<PoolLayout | undefined> {
  if (!/^[a-f0-9]{40}$/.test(sha)) return undefined;
  try {
    const path = await checked(exec, {
      program: 'git',
      args: ['-C', source, 'ls-tree', '--full-tree', '--name-only', sha, '--', splitPoolSource],
      timeout: 10_000,
    });
    if (path === splitPoolSource) return 'split';
    if (path === '') return 'single';
  } catch { /* A failed tree lookup cannot establish that the split source is absent. */ }
}

export async function recordExpectedPoolLayout(exec: Executor, source: string, sha: string, directory: string) {
  const poolLayout = await derivePoolLayout(exec, source, sha);
  writeFileSync(`${directory}/${poolLayoutManifest}`, JSON.stringify({ poolLayout: poolLayout ?? null }), { mode: 0o600 });
}

export function readExpectedPoolLayout(directory: string): PoolLayout | undefined {
  try {
    const layout: unknown = JSON.parse(readFileSync(`${directory}/${poolLayoutManifest}`, 'utf8'))?.poolLayout;
    if (isPoolLayout(layout)) return layout;
  } catch { /* Missing or unreadable manifests provide no layout evidence. */ }
}
