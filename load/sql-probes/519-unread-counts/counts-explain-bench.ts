// DIAGNOSTIC / NOT EVIDENCE — direct pgbench saturation sweep.
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runMoveClient } from '../../move/placement.ts';
import { command, docker, type Stack } from '../../slice5/stack.ts';
import type { VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import { percentiles } from './counts-explain-plan.ts';
import { appOptions, appRole, type queryInputs } from './counts-explain-sql.ts';
import { logLatenciesMs, pgbench } from './probe.ts';

export const exec = promisify(execFile);
export const scope = 'DIAGNOSTIC / NOT EVIDENCE';
export type Artifacts = { text: (file: string, contents: string) => void; json: (file: string, contents: object) => void };

async function runMacClient(name: string, image: string, options: string[], argv: string[], createEnv: NodeJS.ProcessEnv,
  timeout: number, signal: AbortSignal) {
  command('docker', ['create', '--name', name, '--pull', 'never', ...options, image, ...argv], undefined, createEnv);
  try {
    return await exec('docker', ['start', '--attach', name], { signal, timeout, encoding: 'utf8' });
  } finally {
    docker('rm', '-f', name);
  }
}

export async function bench(stack: Stack, image: string, scratch: string, query: ReturnType<typeof queryInputs>,
  seconds: number, artifacts: Artifacts, signal: AbortSignal, verify?: VerifyPlacement) {
  writeFileSync(join(scratch, 'counts.pgb'), query.bench);
  artifacts.text('pgbench-script.pgb', query.bench);
  const results = [];
  const createEnv = { ...process.env, PGPASSWORD: stack.env.LOAD_APP_PASSWORD };
  const sample = () => {
    const cpu = docker('exec', stack.db, 'cat', '/sys/fs/cgroup/cpu.stat');
    const usageUsec = Number(/^usage_usec (\d+)$/m.exec(cpu)?.[1]);
    if (!Number.isFinite(usageUsec)) throw new Error('PostgreSQL cgroup CPU counter unavailable');
    return { monoMs: performance.now(), usageUsec };
  };
  for (const clients of [1, 4, 8, 16]) {
    signal.throwIfAborted();
    console.log(`${scope} · pgbench ${clients} clients, ${seconds}s`);
    const name = `${stack.env.LOAD_PROJECT}-pgbench-${clients}`;
    const options = ['--label', `com.docker.compose.project=${stack.env.LOAD_PROJECT}`, '--network', stack.network,
      '--user', `${process.getuid!()}:${process.getgid!()}`, '-v', `${scratch}:/probe`, '--cap-drop', 'ALL',
      '-e', 'PGPASSWORD', '-e', `PGOPTIONS=${appOptions}`, '-e', 'LC_ALL=C'];
    const prefix = `transactions-${clients}.`;
    const argv = ['pgbench', '-n', '-h', 'db', '-U', appRole, '-d', 'fukulow', '-M', 'prepared',
      '-c', String(clients), '-j', String(clients), '-T', String(seconds), '-f', '/probe/counts.pgb',
      '--log', `--log-prefix=/probe/${prefix}`, ...query.bindings];
    const timeoutMs = (seconds + 20) * 1000;
    const before = sample();
    const { stdout, stderr } = verify
      ? await runMoveClient({ name, dir: scratch, options, image, argv, createEnv, verify, timeoutMs }, signal)
      : await runMacClient(name, image, options, argv, createEnv, timeoutMs, signal);
    const after = sample();
    artifacts.text(`pgbench-${clients}.log`, stdout + '\n' + stderr);
    const raw = readdirSync(scratch).filter(file => file.startsWith(prefix)).sort()
      .map(file => readFileSync(join(scratch, file), 'utf8')).join('');
    artifacts.text(`pgbench-${clients}-transactions.log`, raw);
    const reported = pgbench(stdout);
    const latencies = logLatenciesMs(raw);
    if (!reported.transactions || reported.transactions !== latencies.length ||
      !/^number of failed transactions: 0\b/m.test(stdout)) throw new Error('pgbench transaction log or errors differ');
    const cpuMs = (after.usageUsec - before.usageUsec) / 1000;
    const wallMs = after.monoMs - before.monoMs;
    results.push({ clients, seconds, ...reported, latency: percentiles(latencies), before, after, cpuMs, wallMs,
      dbCores: cpuMs / wallMs, cpuMsPerCall: cpuMs / reported.transactions });
    artifacts.json('pgbench.json', { levels: results });
  }
  return results;
}
