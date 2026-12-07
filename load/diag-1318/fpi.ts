import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function imageLocator(line: string) {
  if (!line.includes('(FPW')) return undefined;
  const found = /^\s+blkref #\d+: rel (\d+\/\d+\/\d+) fork \w+ blk \d+ \(FPW\)/.exec(line);
  assert.ok(found, 'unreadable pg_waldump full-page image reference');
  return found[1];
}

export async function fullPageImages(prefix: string[], range: string[], signal: AbortSignal) {
  const counts = new Map<string, number>();
  const proc = spawn('docker', [...prefix, '--bkp-details', '--fullpage', ...range], {signal, stdio: ['ignore', 'pipe', 'inherit']});
  const done = new Promise<void>((resolve, reject) => {
    proc.once('error', reject);
    proc.once('close', code => code === 0 ? resolve() : reject(new Error('pg_waldump full-page image scan failed')));
  });
  void done.catch(() => {});
  try {
    for await (const line of createInterface({input: proc.stdout, crlfDelay: Infinity})) {
      const locator = imageLocator(line);
      if (locator) counts.set(locator, (counts.get(locator) ?? 0) + 1);
    }
    await done;
    return counts;
  } finally { if (proc.exitCode === null) proc.kill(); }
}
