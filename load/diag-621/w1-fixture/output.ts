import { linkSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export function requireEmptyOut(out: string) {
  try {
    if (readdirSync(out).length) throw new Error(`Refusing non-empty OUT directory: ${out}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function withOutput(out: string, write: (staging: string) => Promise<void>) {
  mkdirSync(out, { recursive: true });
  requireEmptyOut(out);
  const staging = join(out, '.w1-fixture-build');
  mkdirSync(staging);
  const published: string[] = [];
  try {
    await write(staging);
    for (const file of readdirSync(staging)) {
      const path = join(out, file);
      linkSync(join(staging, file), path);
      published.push(path);
    }
  } catch (error) {
    for (const path of published) rmSync(path, { force: true });
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
