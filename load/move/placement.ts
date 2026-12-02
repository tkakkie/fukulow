import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createChildRunner } from '../slice5/child.ts';
import { docker } from '../slice5/stack.ts';
import { composePlacement, runPlacedClient, verifyContainer, type Placement, type VerifyPlacement } from '../slice5/ubuntu-placement.ts';

export function movePlacement(host: NodeJS.Platform, file: string) {
  if (host !== 'linux') return undefined;
  const containers: Placement[] = [];
  const verify: VerifyPlacement = (name, role) => verifyContainer(name, role, entry => {
    containers.push(entry);
    writeFileSync(file, JSON.stringify({ containers }, null, 2) + '\n', { mode: 0o600 });
  });
  return { placement: composePlacement, verify, verifyMigration: true };
}

export async function runMoveClient(o: Omit<Parameters<typeof runPlacedClient>[0], 'run'>, signal: AbortSignal) {
  signal.throwIfAborted();
  const child = createChildRunner({ spawn, docker, setTimeout, clearTimeout });
  const stop = () => child.stop('aborted');
  signal.addEventListener('abort', stop, { once: true });
  try {
    const result = await runPlacedClient({ ...o, run: child.run });
    if (result.timedOut || result.code !== 0) throw Object.assign(new Error('k6 did not complete'), result);
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
