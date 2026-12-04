import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { maintenance } from './relation-wal.ts';
import { restoredRowCounts, withWalFixture, type RestoreOptions } from './wal-fixture.ts';
import { prepareWalArm } from './wal-options.ts';

const createMaintenance = 'CREATE INDEX message_search_terms_maintenance ON public.message_search_terms USING btree (organization_id, message_id)';
const checkpointerSQL = `(SELECT jsonb_build_object('timed', num_timed, 'requested', num_requested,
  'done', num_done, 'statsReset', stats_reset, 'checkpointLsn', checkpoint_lsn)
  FROM pg_stat_checkpointer CROSS JOIN pg_control_checkpoint())`;

export function rebuildCheckpointFailure(before: unknown, after: unknown, logs: string, marker: string) {
  const lines = logs.split('\n');
  const start = lines.findIndex(line => line.endsWith(`LOG:  ${marker} start`));
  const end = lines.findIndex(line => line.endsWith(`LOG:  ${marker} end`));
  if (start < 0 || end <= start) return 'INVALID missing rebuild checkpoint log boundaries';
  // Checkpoint counters can lag a checkpoint that has started but has yet to complete.
  if (!isDeepStrictEqual(before, after) ||
      lines.slice(start + 1, end).some(line => /LOG:  checkpoint (starting|complete):/.test(line)))
    return 'INVALID checkpoint activity during maintenance index rebuild';
}

export function rebuildMaintenanceIndex(restore: RestoreOptions) {
  // The archived #689 maintenance index was 2.3 GB and the build WAL-logs its pages.
  const postgresOptions = ['-c', 'max_wal_size=8GB', '-c', 'lc_messages=C', '-c', 'log_checkpoints=on'];
  return withWalFixture(restore, async ({ owner, psql, logs }) => {
    const definition = owner(`SET search_path = pg_catalog; SELECT pg_get_indexdef('${maintenance}'::regclass);`)
      .split('\n').at(-1);
    if (definition !== createMaintenance) throw new Error('INVALID restored maintenance index definition');
    const settings: Record<string, string> = JSON.parse(owner(`SELECT json_object_agg(name, current_setting(name))
      FROM pg_settings WHERE name IN ('max_wal_size', 'checkpoint_timeout', 'maintenance_work_mem',
        'max_parallel_maintenance_workers', 'wal_level', 'data_checksums', 'server_version',
        'log_checkpoints', 'logging_collector');`));
    if (settings.log_checkpoints !== 'on' || settings.logging_collector !== 'off')
      throw new Error('INVALID rebuild checkpoint logging settings');
    const restoredRows = await restoredRowCounts(psql);
    prepareWalArm(owner, true);
    await psql('VACUUM (FREEZE, ANALYZE) public.message_search_terms;', 'CHECKPOINT;');
    const marker = 'DIAGNOSTIC_621_REBUILD_' + randomUUID();
    const output = await psql(
      `DO $$ BEGIN RAISE LOG '${marker} start'; END $$;`,
      `SELECT json_build_object('checkpointer', ${checkpointerSQL}, 'lsn', pg_current_wal_insert_lsn(),
        'epochMs', extract(epoch FROM clock_timestamp()) * 1000);`,
      createMaintenance,
      `SELECT json_build_object('epochMs', extract(epoch FROM clock_timestamp()) * 1000,
        'lsn', pg_current_wal_insert_lsn(), 'checkpointer', ${checkpointerSQL});`,
      `DO $$ BEGIN RAISE LOG '${marker} end'; END $$;`);
    const [before, after] = output.split('\n').map(line => JSON.parse(line) as
      { checkpointer: unknown; lsn: string; epochMs: number });
    const failure = rebuildCheckpointFailure(before.checkpointer, after.checkpointer, await logs(), marker);
    const { lsn: startLsn } = before, { lsn: endLsn } = after;
    if (![startLsn, endLsn].every(lsn => /^[0-9A-F]+\/[0-9A-F]+$/i.test(lsn)))
      throw new Error('INVALID rebuild WAL LSN');
    const elapsedMs = after.epochMs - before.epochMs;
    const data: { walBytes: number; indexBytes: number; postBuildTermRelTuples: number } = JSON.parse(owner(`
      SELECT json_build_object('walBytes', pg_wal_lsn_diff('${endLsn}', '${startLsn}'),
        'indexBytes', pg_relation_size('${maintenance}'),
        'postBuildTermRelTuples', (SELECT reltuples FROM pg_class WHERE oid='public.message_search_terms'::regclass));`));
    if (![data.walBytes, data.indexBytes].every(n => Number.isSafeInteger(n) && n > 0) ||
        !Number.isFinite(elapsedMs) || elapsedMs <= 0)
      throw new Error('INVALID rebuild elapsed time, WAL or index size');
    return { validity: failure ? 'INVALID' : 'VALID', failure,
      fixture: { dump: restore.dump.identity, restoredRows }, settings, startLsn, endLsn, ...data, elapsedMs,
      checkpointer: { before: before.checkpointer, after: after.checkpointer } };
  }, postgresOptions);
}
