import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { logSettings } from '../diag-621/c3-logs.ts';
import type { Runtime } from '../diag-621/c3-runtime.ts';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { dbCommand } from '../slice5/stack.ts';

export const pgImage = 'postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42';

export function stack(runtime: Runtime, root: string, id: string, labels: string[]) {
  const { docker, sql, wait } = runtime;
  const network = id, pg = `${id}-pg`;
  const password = randomUUID(), setupToken = randomUUID();
  const common = ['--pull=never', ...labels, '--network', network, ...containerCpuArgs('server')];
  const database = (role: string, db: string) => ['-e', `DATABASE_URL=postgres://${role}:${password}@${pg}:5432/${db}`];
  function bound(db: string) { return (query: string, operation = 'collect database evidence') => sql(db, query, operation); }

  return {
    pg, network, bound,
    async start(image: string, verify: () => void) {
      docker('create private network', ['network', 'create', '--internal', ...labels, network]);
      const deploy = resolve(root, 'deploy');
      const files = ['db-roles.sql', 'db-role-settings.sql', 'db-grants.sql'];
      docker('start disposable PostgreSQL', ['run', '-d', ...common, '--name', pg,
        '-e', 'POSTGRES_USER=fukulow', '-e', `POSTGRES_PASSWORD=${password}`, '-e', `POSTGRES_APP_PASSWORD=${password}`,
        '-v', `${deploy}/init-db-roles.sh:/docker-entrypoint-initdb.d/10-db-roles.sh:ro`,
        ...files.flatMap(file => ['-v', `${deploy}/${file}:/opt/fukulow/${file}:ro`]), pgImage, ...dbCommand(),
        ...[...logSettings, 'log_lock_waits=on', 'deadlock_timeout=10ms', 'log_checkpoints=on'].flatMap(setting => ['-c', setting])]);
      await wait('PostgreSQL TCP readiness', () => {
        try {
          docker('probe PostgreSQL', ['exec', pg, 'pg_isready', '-h', '127.0.0.1', '-U', 'fukulow', '-d', 'postgres']);
          return true;
        } catch { return false; }
      }, 60_000);
      verify();
      bound('postgres')('CREATE EXTENSION pg_walinspect;');
      bound('postgres')('CREATE DATABASE seed_base;');
      docker('migrate fixture database', ['run', '--rm', ...common, ...database('fukulow', 'seed_base'),
        '-e', `POSTGRES_APP_PASSWORD=${password}`, image, 'migrate']);
      bound('seed_base')('CREATE EXTENSION pg_stat_statements;');
    },
    async app(name: string, db: string, image: string, timing: boolean) {
      docker('start pinned server', ['run', '-d', ...common, '--name', name, '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges:true', '--ulimit', 'nofile=65536:65536', ...database('fukulow_app', db),
        '-e', 'FUKULOW_ADDR=0.0.0.0:8080', '-e', 'FUKULOW_COOKIE_SECURE=false', '-e', `FUKULOW_SETUP_TOKEN=${setupToken}`,
        '-e', 'FUKULOW_SEND_BURST=10', '-e', 'FUKULOW_SEND_REFILL_PER_SECOND=1', '-e', 'FUKULOW_CLIENT_IP_HEADER=x-load-client-ip',
        '-e', 'FUKULOW_TRUSTED_PROXIES=0.0.0.0/0,::/0', ...(timing ? ['-e', 'FUKULOW_TOPIC_SEND_TIMING=1'] : []), image]);
      if (docker('inspect running server image', ['inspect', '--format', '{{.Image}}', name]) !== image)
        throw new Error('Running server image differs from pin');
      const address = docker('inspect private server address', ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name]);
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) throw new Error('Server has no private IPv4 address');
      const base = `http://${address}:8080`;
      await wait('server readiness', async () => {
        const response = await fetch(base + '/api/v1/ready', { signal: AbortSignal.timeout(1000) }).catch(() => null);
        await response?.body?.cancel();
        return response?.ok;
      }, 30_000);
      return { base, admin: `http://${address}:8097`, sql: bound(db), env: { LOAD_SETUP_TOKEN: setupToken } };
    },
    redact(error: unknown) {
      return (error instanceof Error ? error.message : String(error)).replaceAll(password, '[redacted]').replaceAll(setupToken, '[redacted]');
    },
  };
}

export type Stack = ReturnType<typeof stack>;
