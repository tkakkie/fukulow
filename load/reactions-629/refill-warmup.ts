import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { boundedExec, commandBudget } from './bounded-exec.ts';
import { config } from './config.ts';
import { refillLaunchCommand, refillLaunchReady, stopRefillCommand } from './refill-process.ts';

const exec = promisify(execFile);
const ready = 'replay-refill-warmed';
const cleanupGraceMs = 250;
const { readers, discardedWarmupsPerReaderPerBlock } = config.replay;

export function refillScript(prepare: readonly string[], queries: readonly string[]) {
  // The first pgbench sample contains only warm-up and the bracket handshake.
  // Each SQL statement still runs in its own transaction on this connection.
  return ['\\if :replay_iteration = 0', ...prepare,
    ...Array.from({ length: readers * discardedWarmupsPerReaderPerBlock }, () => queries).flat(),
    `\\shell printf '%s\\n' ${ready} && read reply && test "$reply" = start`,
    '\\else', ...queries, '\\endif', '\\set replay_iteration :replay_iteration + 1', ''].join('\n');
}

type RefillOptions = { signal?: AbortSignal; executable?: string; timeoutMs?: number };

export async function runWarmedRefill(client: string, path: string, args: string[], prepare: (signal: AbortSignal) => Promise<void>,
  before: () => void, after: () => void, { signal, executable = 'docker', timeoutMs = 180_000 }: RefillOptions = {}) {
  signal?.throwIfAborted();
  const execution = exec(executable, ['exec', '-i', client, 'sh', '-c', refillLaunchCommand, 'refill', path, ...args]);
  const { child } = execution;
  const result = execution.then(
    ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
    error => ({ exitCode: error.code ?? null, stdout: error.stdout ?? '', stderr: error.stderr || error.message }),
  );
  const exited = result.then(() => 'exited' as const);
  const lines = createInterface({ input: child.stdout! });
  let launched = false;
  let timedOut = false;
  let completed = false;
  let failed = false;
  let stop!: () => void;
  const stopped = new Promise<'stopped'>(resolve => { stop = () => resolve('stopped'); });
  const startTimer = () => setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  const warmed = new Promise<'warmed'>(resolve => {
    lines.on('line', line => {
      if (line === refillLaunchReady && !launched && !timedOut && !signal?.aborted) {
        launched = true;
        child.stdin!.write('launch\n');
      } else if (line === ready && launched) resolve('warmed');
    });
  });
  // An exiting client can close its pipe just as the host sends a reply.
  child.stdin?.on('error', () => child.stdin?.destroy());
  signal?.addEventListener('abort', stop, { once: true });
  let timer = startTimer();
  try {
    const warmup = await Promise.race([warmed, exited, stopped]);
    signal?.throwIfAborted();
    if (warmup === 'warmed') {
      clearTimeout(timer);
      const preparation = new AbortController();
      const prepareSignal = signal ? AbortSignal.any([signal, preparation.signal]) : preparation.signal;
      const prepared = prepare(prepareSignal).then(() => 'qualified' as const);
      const qualified = await Promise.race([prepared, exited, stopped]);
      if (qualified === 'exited') {
        preparation.abort();
        // Keep caller cancellation responsive even if preparation ignores its signal.
        await Promise.race([prepared.catch(() => {}), stopped]);
      }
      signal?.throwIfAborted();
      if (qualified === 'qualified') {
        before();
        timer = startTimer();
        child.stdin!.end('start\n');
        const timed = await Promise.race([exited, stopped]);
        if (timed === 'stopped') signal?.throwIfAborted();
        after();
        completed = timed === 'exited';
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    lines.close();
    child.stdin?.end();
    try {
      if (launched && (!completed || (await result).exitCode !== 0)) {
        if (!timedOut && !signal?.aborted) {
          await Promise.race([result, delay(cleanupGraceMs, undefined, { ref: false })]);
        }
        await boundedExec(executable, ['exec', client, 'sh', '-c', stopRefillCommand, 'refill', path], commandBudget());
      }
    } catch (error) {
      if (!failed) {
        if (timedOut) throw new Error('pgbench timed out and process cleanup failed', { cause: error });
        throw error;
      }
    } finally {
      child.kill('SIGKILL');
    }
  }
  if (timedOut) {
    const outcome = await Promise.race([result, delay(cleanupGraceMs, null, { ref: false })]);
    return { exitCode: null, stdout: outcome?.stdout ?? '', stderr: outcome?.stderr || 'pgbench timed out' };
  }
  const outcome = await result;
  return !completed && outcome.exitCode === 0 ? { ...outcome, exitCode: null } : outcome;
}
