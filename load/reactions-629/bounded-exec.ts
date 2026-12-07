import { spawn } from 'node:child_process';

// The standalone captures use the same allowance as the harness's Docker log reads.
const standaloneTimeoutMs = 20_000;
const maxBuffer = 256 * 1024 * 1024;

export type CommandBudget = { deadline: number; now: () => number; signal?: AbortSignal };

export function commandBudget(signal?: AbortSignal): CommandBudget {
  return { deadline: performance.now() + standaloneTimeoutMs, now: () => performance.now(), signal };
}

type FailureKind = 'timeout' | 'aborted' | 'error';

class CommandFailure extends Error {
  readonly kind: FailureKind;
  readonly command: string;

  constructor(kind: FailureKind, command: string, reason: string) {
    super(`${reason}: ${command}`);
    this.kind = kind;
    this.command = command;
  }
}

export function checkBudget(budget: CommandBudget, operation: string) {
  if (budget.signal?.aborted) throw new CommandFailure('aborted', operation, 'Observation aborted');
  if (budget.now() >= budget.deadline) throw new CommandFailure('timeout', operation, 'Observation timed out');
}

export function observationFailure(error: unknown, signal?: AbortSignal, timedOut = false) {
  if (error instanceof CommandFailure) return { kind: error.kind, command: error.command, reason: error.message };
  const kind: FailureKind = timedOut ? 'timeout' : signal?.aborted ? 'aborted' : 'error';
  return { kind, reason: error instanceof Error ? error.message : 'Replay observation failed' };
}

export async function boundedExec(file: string, args: string[], budget: CommandBudget, input?: string) {
  const { deadline, now, signal } = budget;
  const command = [file, ...args].join(' ');
  const timeout = () => new CommandFailure('timeout', command, 'Command timed out');
  const aborted = () => new CommandFailure('aborted', command, 'Command aborted');
  if (signal?.aborted) throw aborted();
  if (now() >= deadline) throw timeout();

  return new Promise<string>((resolve, reject) => {
    // A separate POSIX process group lets cancellation kill descendants that inherit the pipes.
    const child = spawn(file, args, { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    let outputBytes = 0, errorBytes = 0;
    let settled = false;
    const timer = setTimeout(() => stop(timeout()), Math.max(0, Math.ceil(deadline - now())));
    const abort = () => stop(aborted());
    const finish = (error?: CommandFailure) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(Buffer.concat(output, outputBytes).toString('utf8').trim());
    };
    const stop = (error: CommandFailure) => {
      if (settled) return;
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch (killError) {
        if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') child.kill('SIGKILL');
      } finally {
        // A process outside the group can still hold a pipe. Settle without waiting for EOF.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        finish(error);
      }
    };
    child.on('error', error => stop(new CommandFailure('error', command, `Could not run command (${error.message})`)));
    child.on('close', (code, killedBy) => {
      if (settled) return;
      if (signal?.aborted) stop(aborted());
      else if (now() >= deadline) stop(timeout());
      else if (code !== 0) finish(new CommandFailure('error', command, `Command failed (${killedBy ?? code})`));
      else finish();
    });
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxBuffer) stop(new CommandFailure('error', command, 'Command stdout exceeded its buffer'));
      else output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errorBytes += chunk.length;
      if (errorBytes > maxBuffer) stop(new CommandFailure('error', command, 'Command stderr exceeded its buffer'));
    });
    // psql may close stdin before reporting its exit status.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') stop(new CommandFailure('error', command, `Could not write command input (${error.message})`));
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else child.stdin.end(input);
  });
}
