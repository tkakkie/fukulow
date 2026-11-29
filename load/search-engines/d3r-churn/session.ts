import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appSessionArguments } from '../bench.ts';
import { timeouts } from '../runtime.ts';

const stderrCap = 4096;
const marker = 'D3R_QUERY_DONE';

export async function withSession<T>(container: string, db: string, app: boolean, stage: string,
  work: (sql: (text: string) => Promise<string>) => Promise<T>,
  open: (file: string, args: string[]) => ChildProcessWithoutNullStreams = spawn) {
  const child = open('docker', ['exec', '-i', ...(app ? appSessionArguments : []), container,
    'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate',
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
  const failure = (code: number | null, timedOut = false) => {
    // Docker and client diagnostics can contain connection details. Only extract a SQLSTATE.
    const sqlstate = stderr.toString().match(/^(?:psql:<stdin>:\d+: )?(?:ERROR|FATAL|PANIC):[ \t]+([0-9A-Z]{5})\r?$/m)?.[1];
    const reason = timedOut ? `${timeouts.psql / 1000} s kill` :
      sqlstate ? `SQLSTATE ${sqlstate}` : `exit code ${code ?? 'unavailable'}`;
    return new Error(`${stage}: psql ${reason}`);
  };
  let completed = false;
  try {
    const result = await work(async text => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeouts.psql);
      try {
        child.stdin.write(`${text}\n\\echo ${marker}\n`);
        const rows: string[] = [];
        for (;;) {
          const line = await lines.next();
          if (line.done || timedOut) throw failure(await done, timedOut);
          if (line.value === marker) return rows.join('\n');
          rows.push(line.value);
        }
      } finally {
        clearTimeout(timer);
      }
    });
    completed = true;
    return result;
  } finally {
    child.stdin.end();
    if (!completed) child.kill();
    const code = await done;
    if (completed && code !== 0) throw failure(code);
  }
}
