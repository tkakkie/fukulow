import { randomUUID } from 'node:crypto';
import { boundedCommand, docker, sql } from '../../search-engines/bench.ts';
import { argumentsForPostgres } from '../../search-engines/d3r/manifest.ts';
import { cleanup, timeouts } from '../../search-engines/runtime.ts';
import { containerCpuArgs } from '../../harness-core/frequency-container-args.ts';
import type { RunChild } from '../../slice5/child.ts';
import type { VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import { sleep } from '../../slice5/stack.ts';
import type { FixtureDump } from './wal-inputs.ts';

const db = 'fixture';
export type RestoreOptions = { dump: Pick<FixtureDump, 'path'>; image: string; verify: VerifyPlacement | undefined;
  checkActive: () => void; run: RunChild };
export type Fixture = { container: string; db: string; owner: (sql: string) => string;
  psql: (...statements: string[]) => Promise<string>; logs: () => Promise<string> };

export async function withWalFixture<T>(options: RestoreOptions, action: (fixture: Fixture) => Promise<T>,
  postgresArguments = argumentsForPostgres) {
  const dump = options.dump.path;
  const container = 'fukulow-621-' + randomUUID();
  const volume = container + '-data';
  const owner = (query: string) => sql(container, db, query);
  const label = 'io.fukulow.diagnostic=621';
  const run = async (operation: string, args: string[]) => {
    const result = await options.run('docker', args, { name: container, timeoutMs: 7_200_000 });
    options.checkActive();
    if (result.code !== 0 || result.timedOut) throw new Error(`Disposable fixture ${operation} failed or timed out`);
    return result;
  };
  try {
    docker('volume', 'create', '--label', label, volume);
    boundedCommand('docker', ['run', '-d', '--pull=never', '--name', container, '--label', label, '--shm-size=1g',
      '--network=none', ...(options.verify ? containerCpuArgs('server') : []),
      '--mount', `type=volume,source=${volume},target=/var/lib/postgresql`,
      '--mount', `type=bind,"source=${dump.replaceAll('"', '""')}",target=/fixture.dump,readonly`,
      '-e', 'POSTGRES_USER=fukulow', '-e', `POSTGRES_DB=${db}`, '-e', 'POSTGRES_PASSWORD', options.image,
      ...postgresArguments, '-c', 'autovacuum=off'],
    timeouts.docker, undefined, { ...process.env, POSTGRES_PASSWORD: randomUUID() });
    options.verify?.(container, 'server');
    if (docker('inspect', '--format', '{{.Image}}', container) !== options.image)
      throw new Error('Restored fixture PostgreSQL image differs from the R pin');
    let ready = false;
    for (let i = 0; i < 180 && !ready; i++) {
      options.checkActive();
      try {
        docker('exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'fukulow', '-d', db);
        ready = true;
      } catch { await sleep(500); }
    }
    if (!ready) throw new Error('Disposable fixture PostgreSQL did not start');
    owner('CREATE ROLE fukulow_app LOGIN NOSUPERUSER NOBYPASSRLS;');
    await run('restore', ['exec', container, 'pg_restore', '-U', 'fukulow', '-d', db,
      '--exit-on-error', '--no-owner', '--no-acl', '/fixture.dump']);
    return await action({ container, db, owner,
      psql: async (...statements) => (await run('psql', ['exec', container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
        '-U', 'fukulow', '-d', db, ...statements.flatMap(statement => ['-c', statement])])).stdout.trim(),
      logs: async () => {
        const { stderr, stdout } = await run('logs', ['logs', container]);
        return stderr + '\n' + stdout;
      },
    });
  } finally {
    await cleanup(container, volume);
  }
}

export async function restoredRowCounts(psql: Fixture['psql']) {
  return JSON.parse(await psql(`SELECT json_build_object(
    'messages', (SELECT count(*) FROM public.messages),
    'messageSearchTerms', (SELECT count(*) FROM public.message_search_terms));`)) as
    { messages: number; messageSearchTerms: number };
}
