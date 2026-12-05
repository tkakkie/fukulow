import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appSessionArguments } from '../bench.ts';
import { begin, genericPlan, searchTimeout } from '../d3r/path.ts';
import { literal } from '../seed.ts';

export type Target = {container: string; database: string; organization: string};
export type Query = (sql: string, limitMs?: number) => Promise<string>;
const end = '__d3r_diag_end__';

export function dockerExecArguments(target: Pick<Target, 'container' | 'database'>): string[] {
  return ['exec', '-i', '-e', 'LC_ALL=C', ...appSessionArguments, target.container,
    'psql', '-XqAt', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate',
    '-U', 'fukulow_app', '-d', target.database];
}

export async function withPsql<T>(target: Target, work: (query: Query) => Promise<T>) {
  const started = performance.now();
  const child = spawn('docker', dockerExecArguments(target));
  const exit = new Promise<number | null>(resolve => {
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  child.stdin.on('error', () => child.kill('SIGKILL'));
  let state = '';
  child.stderr.on('data', chunk => {
    const match = String(chunk).match(/\b(?:ERROR|FATAL):\s+([0-9A-Z]{5})\b/);
    if (match) state = match[1];
  });
  const lines = createInterface({input: child.stdout, crlfDelay: Infinity})[Symbol.asyncIterator]();
  let completed = false;
  try {
    const result = await work(async (sql, limitMs = 15 * 60_000) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), limitMs);
      const output: string[] = [];
      try {
        child.stdin.write(`${sql}\n\\echo ${end}\n`);
        for (;;) {
          const line = await lines.next();
          assert.ok(!line.done, `In-container psql stopped before completing the statement${state ? ` (SQLSTATE ${state})` : ''}`);
          if (line.value === end) return output.join('\n');
          output.push(line.value);
        }
      } finally {
        clearTimeout(timer);
      }
    });
    completed = true;
    child.stdin.end();
    assert.equal(await exit, 0, 'In-container psql exit status');
    return {result, dockerExecWallMs: performance.now() - started};
  } finally {
    if (!completed) {
      child.stdin.destroy();
      child.kill('SIGKILL');
      await exit;
    }
  }
}

export type Timeout = 'production' | 'guard' | 'none';
export function transaction(target: Target, timeout: Timeout) {
  return `${begin}
SELECT set_config('fukulow.organization_id', ${literal(target.organization)}, true) AS organization \\gset
${genericPlan}
${timeout === 'production' ? searchTimeout : `SET LOCAL statement_timeout = '${timeout === 'guard' ? '60s' : '0'}';`}`;
}

export const appQuery = (query: Query, target: Target, sql: string) =>
  query(`${transaction(target, 'none')}\n${sql}\nCOMMIT;`);
