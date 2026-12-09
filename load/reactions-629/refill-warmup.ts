import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { config } from './config.ts';

const exec = promisify(execFile);
const ready = 'replay-refill-warmed';
const timeoutMs = 180000;
const { readers, discardedWarmupsPerReaderPerBlock } = config.replay;

export function refillScript(prepare: readonly string[], queries: readonly string[]) {
  // The first pgbench sample contains only warm-up and the bracket handshake.
  // Each SQL statement still runs in its own transaction on this connection.
  return ['\\if :replay_iteration = 0', ...prepare,
    ...Array.from({ length: readers * discardedWarmupsPerReaderPerBlock }, () => queries).flat(),
    `\\shell printf '%s\\n' ${ready} ; read reply && test "$reply" = start`,
    '\\else', ...queries, '\\endif', '\\set replay_iteration :replay_iteration + 1', ''].join('\n');
}

export async function runWarmedRefill(args: string[], prepare: () => Promise<void>, before: () => void, after: () => void) {
  const execution = exec('docker', args);
  const { child } = execution;
  const result = execution.then(
    ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
    error => ({ exitCode: error.code ?? null, stdout: error.stdout ?? '', stderr: error.stderr || error.message }),
  );
  const lines = createInterface({ input: child.stdout! });
  const warmed = new Promise<boolean>(resolve => {
    lines.on('line', line => { if (line === ready) resolve(true); });
    lines.once('close', () => resolve(false));
  });
  // A failed client can close its pipe just as the host finishes qualification.
  child.stdin?.on('error', () => child.kill());
  let timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    if (!await warmed) {
      const failed = await result;
      return { ...failed, exitCode: failed.exitCode || null };
    }
    clearTimeout(timer);
    await prepare();
    before();
    timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdin!.end('start\n');
    const completed = await result;
    after();
    return completed;
  } finally {
    clearTimeout(timer);
    lines.close();
    child.stdin?.end();
    child.kill();
    await result;
  }
}
