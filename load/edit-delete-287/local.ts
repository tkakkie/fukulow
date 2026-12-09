import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { busy, claim, refuseBusy } from '../startup-1367-diag/host.ts';
import { docker } from '../first-paint-1487/docker.ts';
import { CleanupUnconfirmed } from './cleanup.ts';

export async function interruptible<T>(action: (signal: AbortSignal) => Promise<T>) {
  const stop = new AbortController();
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const abort = (signal: NodeJS.Signals) => stop.abort(new Error(`Interrupted by ${signal}`));
  for (const signal of signals) process.on(signal, abort);
  try {
    const result = await action(stop.signal);
    stop.signal.throwIfAborted();
    return result;
  } finally {
    for (const signal of signals) process.off(signal, abort);
  }
}

export async function withScratch<T>(parent: string, action: (scratch: string) => Promise<T>) {
  const scratch = mkdtempSync(join(parent, '.edit-delete-287-'));
  try { return await action(scratch); }
  finally { rmSync(scratch, {recursive: true}); }
}

export async function withLocalLock<T>(hostBusy: string,
  action: (scratch: string, signal: AbortSignal, assertOwned: () => void) => Promise<T>) {
  if (process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) throw new Error('Ambiguous Docker endpoint');
  const endpoint = process.env.DOCKER_HOST || docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  if (!endpoint.startsWith('unix:///')) throw new Error('Expected a local Docker socket');
  if (process.platform === 'darwin' && hostBusy !== busy) throw new Error(`Mac smoke requires the host lock ${busy}`);
  refuseBusy(hostBusy);
  return interruptible(signal => withScratch(dirname(hostBusy), async scratch => {
    const lock = claim(scratch, hostBusy);
    let release = true;
    try {
      if (docker(['ps', '-q'])) throw new Error('Foreign container running');
      lock.assertOwned();
      return await action(scratch, signal, lock.assertOwned);
    } catch (error) {
      release = !(error instanceof CleanupUnconfirmed);
      throw error;
    } finally { if (release) lock.release(); }
  }));
}
