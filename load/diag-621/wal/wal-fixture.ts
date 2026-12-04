import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { boundedCommand, docker, sql } from '../../search-engines/bench.ts';
import { argumentsForPostgres } from '../../search-engines/d3r/manifest.ts';
import { cleanup, timeouts } from '../../search-engines/runtime.ts';
import { containerCpuArgs } from '../../harness-core/frequency-container-args.ts';
import type { RunChild } from '../../slice5/child.ts';
import type { VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import { sleep } from '../../slice5/stack.ts';
import { maintenance } from './relation-wal.ts';
import { prepareWalArm } from './wal-options.ts';

const db = 'fixture';
export type RestoreOptions = { dump: string; image: string; verify: VerifyPlacement; checkActive: () => void; run: RunChild };
type Fixture = { container: string; db: string; owner: (sql: string) => string; indexBuild: () => Promise<void> };

export async function withWalFixture<T>(options: RestoreOptions, action: (fixture: Fixture) => Promise<T>) {
  const dump = realpathSync(options.dump);
  if (!statSync(dump).isFile()) throw new Error('Expected a custom-format synthetic fixture dump');
  const container = 'fukulow-621-' + randomUUID();
  const volume = container + '-data';
  const owner = (query: string) => sql(container, db, query);
  const label = 'io.fukulow.diagnostic=621';
  const exec = async (operation: string, args: string[]) => {
    const result = await options.run('docker', ['exec', container, ...args], { name: container, timeoutMs: 7_200_000 });
    options.checkActive();
    if (result.code !== 0 || result.timedOut) throw new Error(`Disposable fixture ${operation} failed or timed out`);
  };
  try {
    docker('volume', 'create', '--label', label, volume);
    boundedCommand('docker', ['run', '-d', '--pull=never', '--name', container, '--label', label, '--shm-size=1g',
      '--network=none', ...containerCpuArgs('server'), '--mount', `type=volume,source=${volume},target=/var/lib/postgresql`,
      '--mount', `type=bind,"source=${dump.replaceAll('"', '""')}",target=/fixture.dump,readonly`,
      '-e', 'POSTGRES_USER=fukulow', '-e', `POSTGRES_DB=${db}`, '-e', 'POSTGRES_PASSWORD', options.image,
      ...argumentsForPostgres, '-c', 'autovacuum=off'],
    timeouts.docker, undefined, { ...process.env, POSTGRES_PASSWORD: randomUUID() });
    options.verify(container, 'server');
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
    await exec('restore', ['pg_restore', '-U', 'fukulow', '-d', db, '--exit-on-error', '--no-owner', '--no-acl', '/fixture.dump']);
    return await action({ container, db, owner, indexBuild: () => exec('index build',
      ['psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', db, '-c', createMaintenance]) });
  } finally {
    await cleanup(container, volume);
  }
}

const createMaintenance = 'CREATE INDEX message_search_terms_maintenance ON public.message_search_terms USING btree (organization_id, message_id)';

export async function rebuildMaintenanceIndex({ owner, indexBuild }: Fixture) {
  const definition = owner(`SET search_path = pg_catalog; SELECT pg_get_indexdef('${maintenance}'::regclass);`)
    .split('\n').at(-1);
  if (definition !== createMaintenance) throw new Error('INVALID restored maintenance index definition');
  prepareWalArm(owner, true);
  owner('CHECKPOINT;');
  const startLsn = owner('SELECT pg_current_wal_insert_lsn();');
  if (!/^[0-9A-F]+\/[0-9A-F]+$/i.test(startLsn)) throw new Error('INVALID rebuild start LSN');
  const start = performance.now();
  await indexBuild();
  const elapsedMs = performance.now() - start;
  const data: { endLsn: string; walBytes: number; indexBytes: number; estimatedTermRows: number } = JSON.parse(owner(`
    WITH endpoint AS MATERIALIZED (SELECT pg_current_wal_insert_lsn() AS lsn)
    SELECT json_build_object('endLsn', lsn, 'walBytes', pg_wal_lsn_diff(lsn, '${startLsn}'),
      'indexBytes', pg_relation_size('${maintenance}'),
      'estimatedTermRows', (SELECT reltuples FROM pg_class WHERE oid='public.message_search_terms'::regclass))
    FROM endpoint;`));
  if (![data.walBytes, data.indexBytes].every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error('INVALID WAL or index size after rebuild');
  return { startLsn, ...data, elapsedMs };
}
