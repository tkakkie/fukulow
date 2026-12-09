import { spawn } from 'node:child_process';
import { boundedExec } from '../reactions-629/bounded-exec.ts';
import type { RunStack } from './stack.ts';

export const databaseQuery = (stack: RunStack, sql: string, signal: AbortSignal) =>
  boundedExec('docker', ['exec', '-i', stack.db, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', 'fukulow', '-At'],
    {now: () => performance.now(), deadline: performance.now() + 2 * 3600_000, signal}, sql);

export async function searchVerification(stack: RunStack, organization: string, signal: AbortSignal) {
  return new Promise<{exit: number | null; stdout: string}>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn('docker', ['exec', stack.app, 'fukulow-server', 'search-terms', 'verify', organization],
      {signal, stdio: ['ignore', 'pipe', 'ignore']});
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', part => { stdout += part; });
    child.once('error', reject);
    child.once('close', exit => resolve({exit, stdout}));
  });
}

export function searchOutcome({exit, stdout}: Awaited<ReturnType<typeof searchVerification>>) {
  if (exit === 0 && / status=consistent /.test(stdout)) return true;
  if (exit === 1 && / status=mismatch /.test(stdout)) return false;
  return undefined;
}
