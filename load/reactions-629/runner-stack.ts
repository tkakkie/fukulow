import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { command, startStack } from '../slice5/stack.ts';
import { composePlacement, type Placement } from '../slice5/ubuntu-placement.ts';
import { config, type Arm } from './config.ts';
import type { buildReplayArm } from './arm-provenance.ts';
import { verifyStackContainer } from './ubuntu-placement.ts';
import { refillSocketVolume, ubuntuWorkloadLabel } from './ubuntu-refill.ts';

export const roles = { api: 'fukulow_app', observer: 'replay_observer', refill: 'replay_refill', purger: 'replay_purger' } as const;
const receiptDiscovery = {
  A: 'fukulow_receipt_discovery_organizations',
  B: 'fukulow_next_maintenance_organization',
} as const;

export function archiveRuntime(commit: string, directory: string, ubuntu = false) {
  mkdirSync(directory);
  const archive = join(directory, 'runtime.tar');
  command('git', [...(ubuntu ? ['--no-lazy-fetch'] : []), 'archive', '--format=tar', '--output=' + archive,
    commit, 'load/compose.yml', 'deploy']);
  command('tar', ['-xf', archive, '-C', directory]);
  if (ubuntu) {
    // The PostgreSQL image reads these bind mounts as its own UID on native Docker.
    chmodSync(join(directory, 'deploy/init-db-roles.sh'), 0o755);
    for (const name of ['db-roles.sql', 'db-role-settings.sql', 'db-grants.sql'])
      chmodSync(join(directory, 'deploy', name), 0o644);
  }
}

export function armStack(arm: Arm, build: ReturnType<typeof buildReplayArm>, source: string, dir: string, runId: string,
  prepare?: (sql: (query: string) => string) => void, savePlacement?: (entry: Placement) => void) {
  const password = randomUUID();
  const { database } = config.replay;
  return startStack({
    project: runId, id: arm, source, image: build.image, privateDir: dir, burst: 10, refill: 1, port: '0',
    ...(savePlacement && {
      ubuntu: { placement: composePlacement, postgresSocketVolume: refillSocketVolume,
        labels: { [ubuntuWorkloadLabel.key]: ubuntuWorkloadLabel.value },
        verify: (name, role) => verifyStackContainer(name, role, savePlacement) },
    }),
    dbOptions: ['-c', 'log_checkpoints=' + database.logCheckpoints,
      '-c', 'log_autovacuum_min_duration=' + database.logAutovacuumMinDurationMs,
      '-c', 'log_timezone=UTC', '-c', 'log_line_prefix=%m [%p] [%u@%d] ', '-c', 'log_parameter_max_length=0'],
    appEnvironment: {
      FUKULOW_RECEIPT_PURGE_MEASUREMENT: prepare ? '1' : '0',
      FUKULOW_RECEIPT_PURGE_DATABASE_URL: `postgres://${roles.purger}:${password}@db:5432/fukulow`,
    },
    prepareDatabase(sql) {
      sql(`CREATE EXTENSION pg_stat_statements;
        CREATE ROLE ${roles.observer} LOGIN SUPERUSER;
        CREATE ROLE ${roles.refill} LOGIN;
        GRANT USAGE ON SCHEMA public TO ${roles.refill};
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${roles.refill};
        ALTER ROLE ${roles.refill} SET jit=off;
        ALTER ROLE ${roles.refill} SET statement_timeout='10s';
        ALTER ROLE ${roles.refill} SET plan_cache_mode=force_generic_plan;
        REVOKE EXECUTE ON FUNCTION pg_stat_statements_reset(oid,oid,bigint,boolean),
          pg_stat_reset(), pg_stat_reset_shared(text), pg_stat_reset_single_table_counters(oid),
          pg_stat_reset_single_function_counters(oid) FROM PUBLIC;
        CREATE ROLE ${roles.purger} LOGIN PASSWORD '${password}';
        GRANT USAGE ON SCHEMA public TO ${roles.purger};
        GRANT SELECT, DELETE, UPDATE (created_at) ON operation_receipts TO ${roles.purger};
        GRANT EXECUTE ON FUNCTION public.${receiptDiscovery[arm]}(uuid) TO ${roles.purger};`);
      prepare?.(sql);
    },
  });
}
