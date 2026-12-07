import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { cleanup } from '../../search-engines/runtime.ts';

const database = 'fukulow';
export const image = 'postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328';
export const publish = '127.0.0.1::5432';
export const settings = { max_wal_size: '8GB', jit: 'off' };

function docker(args: string[], options: { signal?: AbortSignal; input?: string; output?: number;
  env?: NodeJS.ProcessEnv; timeoutMs?: number; quiet?: boolean } = {}) {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 7_200_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
    // The CLI owns signal handling even when the terminal signals its foreground process group.
    const child = spawn('docker', args, { detached: true, signal, killSignal: 'SIGKILL', env: options.env,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', options.output ?? 'pipe', options.quiet ? 'ignore' : 'inherit'] });
    let stdout = '';
    let failure: Error | undefined;
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stdin?.on('error', error => { failure ??= error; });
    child.on('error', error => { failure ??= error; });
    child.on('close', code => {
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve({ code, stdout: stdout.trim() });
    });
    child.stdin?.end(options.input);
  });
}

export type Postgres = {
  psql: (sql: string, options?: { transaction?: boolean; variables?: Record<string, number>;
    asApp?: boolean }) => Promise<string>;
  createAppRole: () => Promise<string>;
  dump: (path: string) => Promise<string>;
};

export async function withPostgres<T>(signal: AbortSignal, action: (db: Postgres) => Promise<T>) {
  const name = 'fukulow-621-w1-' + randomUUID();
  const volume = name + '-data';
  const password = randomUUID();
  const appPassword = randomUUID();
  const exec = async (args: string[], options?: Parameters<typeof docker>[1]) => {
    const result = await docker(['exec', ...args], { ...options, signal });
    if (result.code !== 0) throw new Error(`Container command failed (exit ${result.code})`);
    return result.stdout;
  };
  const psql: Postgres['psql'] = (sql, { transaction, variables = {}, asApp } = {}) => exec([
    '-i', ...(asApp ? ['-e', 'PGPASSWORD'] : []), name, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
    '-U', asApp ? 'fukulow_app' : database, '-d', database, ...(asApp ? ['-h', '127.0.0.1'] : []),
    ...(transaction ? ['-1'] : []), ...Object.entries(variables).flatMap(([key, value]) => ['-v', `${key}=${value}`]),
    '-f', '-',
  ], { input: sql, env: asApp ? { ...process.env, PGPASSWORD: appPassword } : undefined });

  // Pull separately so an interrupted pull cannot leave a container or volume.
  const inspected = await docker(['image', 'inspect', '--format', '{{.Id}}', image], { signal, quiet: true });
  if (inspected.code !== 0) {
    if ((await docker(['pull', image], { signal })).code !== 0) throw new Error('Could not pull the pinned PostgreSQL image');
  }

  signal.throwIfAborted();
  try {
    // Let Docker finish allocating the known names before cleanup even if interrupted during startup.
    const started = await docker(['run', '-d', '--pull=never', '--name', name, '--publish', publish,
      '--shm-size=1g', '--mount', `type=volume,source=${volume},target=/var/lib/postgresql`,
      '-e', `POSTGRES_USER=${database}`, '-e', `POSTGRES_DB=${database}`, '-e', 'POSTGRES_PASSWORD',
      image, ...Object.entries(settings).flatMap(([key, value]) => ['-c', `${key}=${value}`])],
    { env: { ...process.env, POSTGRES_PASSWORD: password }, timeoutMs: 120_000 });
    if (started.code !== 0) throw new Error('Could not start disposable PostgreSQL');
    let ready = false;
    for (let attempt = 0; attempt < 120 && !ready; attempt++) {
      const result = await docker(['exec', name, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', database, '-d', database],
        { signal, timeoutMs: 5_000 });
      ready = result.code === 0;
      if (!ready) await setTimeout(500, undefined, { signal });
    }
    if (!ready) throw new Error('Disposable PostgreSQL was not ready over TCP');
    return await action({
      psql,
      createAppRole: () => psql(`CREATE ROLE fukulow_app LOGIN PASSWORD '${appPassword}' NOSUPERUSER NOINHERIT NOBYPASSRLS;`),
      dump: async path => {
        const output = openSync(path, 'wx');
        try {
          return await exec([name, 'pg_dump', '-U', database, '-d', database, '-Fc'], { output });
        } finally {
          closeSync(output);
        }
      },
    });
  } finally {
    await cleanup(name, volume);
  }
}
