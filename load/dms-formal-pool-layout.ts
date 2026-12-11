import { readFileSync } from 'node:fs';

export type PoolLayout = 'single' | 'split';
export const poolLayoutManifest = 'pool-layout.json';

export function isPoolLayout(value: unknown): value is PoolLayout {
  return value === 'single' || value === 'split';
}

export function readExpectedPoolLayout(directory: string): PoolLayout | undefined {
  try {
    const layout: unknown = JSON.parse(readFileSync(`${directory}/${poolLayoutManifest}`, 'utf8'))?.poolLayout;
    if (isPoolLayout(layout)) return layout;
  } catch { /* Missing or unreadable manifests provide no layout evidence. */ }
}
