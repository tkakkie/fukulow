import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { cancellation } from './session-evidence.ts';

type Limits = {requestMs: number; maxRowBytes: number};
type Failure = {
  reason: 'request-timeout' | 'aborted' | 'child-error' | 'child-exit' | 'stdin-error' | 'stdout-error' | 'stderr-error' |
    'unexpected-output' | 'oversized-output';
  monoMs: number;
  requestStartedMonoMs?: number;
  deadlineMonoMs?: number;
  error?: ReturnType<typeof errorDetails>;
};

export type DiagnosticConnectionStop = {
  failure?: Failure;
  exit?: {code: number | null; signal: NodeJS.Signals | null; monoMs: number};
  closedInTime: boolean;
  stderrTail: string;
  stderrTruncated: boolean;
  postgres: ReturnType<typeof cancellation>;
};

export function errorDetails(error: unknown) {
  if (!(error instanceof Error)) return {message: String(error)};
  return {name: error.name, message: error.message, code: (error as NodeJS.ErrnoException).code};
}

const stderrCap = 4096;
const closeWaitMs = 250;
type Child = Pick<ChildProcess, 'on' | 'once' | 'kill'> &
  Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr'>;

export function diagnosticConnection(args: string[], query: string, limits: Limits,
  open: (file: string, args: string[]) => Child = spawn,
  now = () => performance.now()) {
  const child = open('docker', args);
  let pending: ((value?: string) => void) | undefined;
  let chunks: Buffer[] = [];
  let bytes = 0;
  let stderr = Buffer.alloc(0);
  let stderrTruncated = false;
  let dead = false;
  let failure: Failure | undefined;
  let exit: DiagnosticConnectionStop['exit'];
  const closed = new Promise<void>(resolve => {
    child.once('close', (code, signal) => {
      exit ??= {code, signal, monoMs: now()};
      fail('child-exit');
      resolve();
    });
  });

  function terminate() {
    if (dead) return;
    dead = true;
    pending?.();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill('SIGKILL');
  }

  function fail(reason: Failure['reason'], fields: Partial<Failure> = {}) {
    if (dead) return;
    failure = {reason, monoMs: now(), ...fields};
    terminate();
  }

  child.on('error', error => fail('child-error', {error: errorDetails(error)}));
  child.once('exit', (code, signal) => { exit = {code, signal, monoMs: now()}; });
  child.stdin.on('error', error => fail('stdin-error', {error: errorDetails(error)}));
  child.stdout.on('error', error => fail('stdout-error', {error: errorDetails(error)}));
  child.stderr.on('error', error => fail('stderr-error', {error: errorDetails(error)}));
  child.stderr.on('data', (chunk: Buffer) => {
    stderrTruncated ||= stderr.length + chunk.length > stderrCap;
    stderr = Buffer.concat([stderr.subarray(Math.max(0, stderr.length + chunk.length - stderrCap)),
      chunk.subarray(Math.max(0, chunk.length - stderrCap))]);
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (!pending) return fail('unexpected-output');
    bytes += chunk.length;
    if (bytes > limits.maxRowBytes + 1) return fail('oversized-output');
    chunks.push(chunk);
    if (chunk.at(-1) !== 10) return;
    const line = Buffer.concat(chunks, bytes).toString('utf8').trimEnd();
    chunks = [];
    bytes = 0;
    pending(line);
  });

  return {
    read(signal: AbortSignal) {
      return new Promise<string | undefined>(resolve => {
        if (dead || signal.aborted) return resolve(undefined);
        const requestStartedMonoMs = now();
        const deadlineMonoMs = requestStartedMonoMs + limits.requestMs;
        const deadline = setTimeout(() => fail('request-timeout', {requestStartedMonoMs, deadlineMonoMs}), limits.requestMs);
        const abort = () => fail('aborted');
        signal.addEventListener('abort', abort, {once: true});
        pending = value => {
          clearTimeout(deadline);
          signal.removeEventListener('abort', abort);
          pending = undefined;
          resolve(value);
        };
        child.stdin.write(query);
      });
    },
    async close(): Promise<DiagnosticConnectionStop> {
      terminate();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closedInTime = await Promise.race([closed.then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), closeWaitMs); })]);
      clearTimeout(timer);
      const stderrTail = stderr.toString('utf8');
      const postgres = cancellation(stderrTail, exit?.code ?? null, failure?.reason === 'request-timeout');
      return {failure, exit, closedInTime, stderrTail, stderrTruncated, postgres};
    },
  };
}
