import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appSessionArguments } from '../bench.ts';
import { timeouts } from '../runtime.ts';
import { cancellation, recordGroup } from './session-evidence.ts';

const stderrCap = 4096;
const marker = 'D3R_QUERY_DONE';

export class SessionError extends Error {
  readonly diagnostic: ReturnType<typeof cancellation>;
  readonly elapsedMs: number;

  constructor(message: string, diagnostic: ReturnType<typeof cancellation>, elapsedMs: number) {
    super(message);
    this.diagnostic = diagnostic;
    this.elapsedMs = elapsedMs;
  }
}

export type SessionSql = (text: string, label?: string | number,
  timing?: (sentMonoMs: number, completedMonoMs: number) => void) => Promise<string>;

export async function withSession<T>(container: string, db: string, app: boolean, stage: string,
  work: (sql: SessionSql) => Promise<T>,
  open: (file: string, args: string[]) => ChildProcessWithoutNullStreams = spawn) {
  const child = open('docker', ['exec', '-i', ...(app ? appSessionArguments : []), container,
    'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
    '-U', app ? 'fukulow_app' : 'fukulow', '-d', db]);
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let stderr = Buffer.alloc(0);
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = Buffer.concat([stderr.subarray(Math.max(0, stderr.length + chunk.length - stderrCap)),
      chunk.subarray(Math.max(0, chunk.length - stderrCap))]);
  });
  child.stdin.on('error', () => child.kill());
  child.on('error', () => {}); // The close event follows even when spawning fails.
  const done = new Promise<number | null>(resolve => child.once('close', resolve));
  const failure = (group: string, start: number, code: number | null, timedOut = false, timeoutMs = timeouts.psql) => {
    const diagnostic = cancellation(stderr.toString(), code, timedOut);
    const {elapsedMs} = recordGroup(group, start, diagnostic);
    const reason = timedOut ? `${timeoutMs / 1000} s kill` : diagnostic.sqlstate ?
      `SQLSTATE ${diagnostic.sqlstate} (${diagnostic.reason})` : `exit code ${code ?? 'unavailable'}`;
    return new SessionError(`${group}: psql ${reason}`, diagnostic, elapsedMs);
  };
  let completed = false;
  let groupNumber = 0;
  try {
    const result = await work(async (text, label, timing) => {
      groupNumber++;
      const group = `${stage}: ${typeof label === 'string' ? label : `group ${groupNumber}`}`;
      const timeoutMs = typeof label === 'number' ? label : timeouts.psql;
      const start = performance.now();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      const sentMonoMs = timing ? performance.now() : 0;
      let completedMonoMs: number | undefined;
      try {
        child.stdin.write(`${text}\n\\echo ${marker}\n`);
        const rows: string[] = [];
        for (;;) {
          const line = await lines.next();
          if (line.done || timedOut) throw failure(group, start, await done, timedOut, timeoutMs);
          if (line.value === marker) {
            if (timing) completedMonoMs = performance.now();
            recordGroup(group, start);
            return rows.join('\n');
          }
          rows.push(line.value);
        }
      } finally {
        clearTimeout(timer);
        timing?.(sentMonoMs, completedMonoMs ?? performance.now());
      }
    });
    completed = true;
    return result;
  } finally {
    const closing = performance.now();
    child.stdin.end();
    if (!completed) child.kill();
    const code = await done;
    if (completed && code !== 0) throw failure(`${stage}: close session`, closing, code);
  }
}
