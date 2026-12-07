import { execFileSync } from 'node:child_process';
import { linkSync, lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runs } from './check.ts';
import { label } from './plan.ts';

export const busy = join(runs, 'HOST-BUSY');

export function refuseBusy(busyPath = busy) {
  if (lstatSync(busyPath, { throwIfNoEntry: false })) throw new Error(`HOST-BUSY already exists at ${busyPath}`);
}

export function claim(out: string, busyPath = busy) {
  const marker = join(out, 'host-claim');
  writeFileSync(marker, `${label}\npid=${process.pid}\nout=${out}\n`, { flag: 'wx' });
  linkSync(marker, busyPath);
  const owner = lstatSync(marker);
  function assertOwned() {
    const current = lstatSync(busyPath, { throwIfNoEntry: false });
    if (!current || current.ino !== owner.ino || current.dev !== owner.dev) {
      throw new Error('HOST-BUSY missing or replaced');
    }
  }
  return { assertOwned, release() { assertOwned(); unlinkSync(busyPath); } };
}

export async function waitQuiet(findForeign: (comm: string, args: string, pid: number) => string[],
  note: (message: string) => void, signal: AbortSignal) {
  const deadline = performance.now() + 12 * 3600_000;
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 64 * 1024 ** 2 }).trim();
  const ps = (column: string) => run('ps', ['-ww', '-axo', `pid=,ppid=,${column}=`]);
  let since: number | undefined;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    refuseBusy();
    const reasons = findForeign(ps('comm'), ps('args'), process.pid);
    if (!run('pmset', ['-g', 'batt']).includes("'AC Power'")) reasons.push('not on AC');
    const load = loadavg()[0];
    if (load >= 2.5) reasons.push(`load1 ${load.toFixed(2)} >= 2.5`);
    if (run('docker', ['ps', '-q'])) reasons.push('containers running');
    const now = performance.now();
    if (reasons.length) {
      since = undefined;
      note(`Waiting: ${reasons.join(', ')}`);
    } else {
      since ??= now;
      note(`Quiet for ${Math.floor((now - since) / 1000)} seconds (load1 ${load.toFixed(2)})`);
      if (now - since >= 180_000) return;
    }
    await delay(10_000, undefined, { signal });
  }
  throw new Error('No three-minute quiet window within 12 hours');
}
