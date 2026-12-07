import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { docker } from '../../slice5/stack.ts';
import { maintenance } from './relation-wal.ts';
import { restoredRowCounts, withWalFixture, type RestoreOptions } from './wal-fixture.ts';
import type { RebuildFixture } from './wal-inputs.ts';
import { prepareWalArm } from './wal-options.ts';
import { startRebuildSampler, summarizeRebuildSamples } from './wal-rebuild-sampler.ts';
import { configureRebuild, rebuildDiskCapacity, rebuildPostgresArguments } from './wal-rebuild-setup.ts';
import { hostRebuildStats, rebuildCheckpointFailure, rebuildCheckpointReasons, rebuildIoDeltas,
  rebuildLogWindow, rebuildStatsSql, rebuildTempLog, rebuildValidity, rebuildWorkerLog, type RebuildStats } from './wal-rebuild-stats.ts';

const createMaintenance = 'CREATE INDEX message_search_terms_maintenance ON public.message_search_terms USING btree (organization_id, message_id)';
const cacheState = 'post-restore OS page cache, not dropped';
const sampleFile = 'rebuild-samples.jsonl';
const forceStatsFlush = 'DO $$ BEGIN PERFORM pg_stat_force_next_flush(); END $$;';
type Capture = { out: string; markStart: () => void; save: (file: string, value: Record<string, unknown>) => void };
type Markers = { startMs: number; endMs: number; startLsn: string; endLsn: string };

function markBuild(marker: string, side: 'start' | 'end') {
  return `DO $$ BEGIN
    PERFORM set_config('fukulow.rebuild_${side}_lsn', pg_current_wal_insert_lsn()::text, false);
    PERFORM set_config('fukulow.rebuild_${side}_ms', (extract(epoch FROM clock_timestamp()) * 1000)::text, false);
    RAISE LOG '${marker} ${side}';
  END $$;`;
}

const readMarkers = `SELECT json_build_object(
  'startMs', current_setting('fukulow.rebuild_start_ms')::numeric, 'endMs', current_setting('fukulow.rebuild_end_ms')::numeric,
  'startLsn', current_setting('fukulow.rebuild_start_lsn'), 'endLsn', current_setting('fukulow.rebuild_end_lsn'));`;

export function validateRestoredRows(restored: Awaited<ReturnType<typeof restoredRowCounts>>, expected?: typeof restored) {
  if (!Object.values(restored).every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error('INVALID restored fixture row counts');
  if (expected && !isDeepStrictEqual(restored, expected))
    throw new Error(`INVALID restored fixture row counts differ from fixture-meta.json (restored ${JSON.stringify(restored)}, expected ${JSON.stringify(expected)})`);
}

export function rebuildMaintenanceIndex(restore: RestoreOptions & { dump: RebuildFixture }, { out, markStart, save }: Capture) {
  const { expectedRows, ...metadata } = restore.dump.metadata;
  return withWalFixture(restore, async fixture => {
    const { container, db, owner, psql, logs } = fixture;
    const definition = owner(`SET search_path = pg_catalog; SELECT pg_get_indexdef('${maintenance}'::regclass);`)
      .split('\n').at(-1);
    if (definition !== createMaintenance) throw new Error('INVALID restored maintenance index definition');
    const restoredRows = await restoredRowCounts(psql);
    validateRestoredRows(restoredRows, expectedRows);
    const restoredIndexBytes = Number(owner(`SELECT pg_relation_size('${maintenance}');`));
    const { settings, ceiling, failure: settingsFailure } = await configureRebuild(owner, restoredIndexBytes);
    const setup = { fixture: { dump: restore.dump.identity, restoredRows, ...metadata, expectedRows },
      definition, cacheState, settings, ...ceiling };
    if (settingsFailure) {
      save('rebuild-setup.json', { ...setup, failure: settingsFailure });
      throw new Error(settingsFailure);
    }
    prepareWalArm(owner, true);
    await psql('VACUUM (FREEZE, ANALYZE) public.message_search_terms;', 'CHECKPOINT;');
    const disk = rebuildDiskCapacity(container, ceiling);
    const capacity = { ...setup, disk };
    save('rebuild-setup.json', capacity);
    if (disk.failure) throw new Error(disk.failure);
    const device = docker('exec', container, 'sh', '-ec', 'stat -Lc "%Hd:%Ld" "$PGDATA"');
    const marker = 'DIAGNOSTIC_621_REBUILD_' + randomUUID();
    const path = join(out, sampleFile);
    restore.checkActive();
    markStart();
    const sampler = await startRebuildSampler(container, db, path);
    if (sampler.startupFailure) {
      const failure = await sampler.stop() ?? sampler.startupFailure;
      save('rebuild-index.json', { ...capacity, validity: 'INVALID', failure,
        checks: [{ name: 'sampler', passed: false, detail: failure }] });
      return failure;
    }

    let samplerFailure: string | undefined;
    const hostBefore = hostRebuildStats(device);
    let output: string, hostAfter: ReturnType<typeof hostRebuildStats>;
    try {
      output = await psql(
        'SET log_min_messages = debug1;',
        forceStatsFlush,
        rebuildStatsSql,
        markBuild(marker, 'start'),
        createMaintenance,
        markBuild(marker, 'end'),
        forceStatsFlush,
        rebuildStatsSql,
        readMarkers);
      hostAfter = hostRebuildStats(device);
    } finally {
      samplerFailure = await sampler.stop();
    }
    const [before, after, markers] = output.split('\n').map(line => JSON.parse(line)) as [RebuildStats, RebuildStats, Markers];
    const { startMs, endMs, startLsn, endLsn } = markers;
    if (![startLsn, endLsn].every(lsn => /^[0-9A-F]+\/[0-9A-F]+$/i.test(lsn)))
      throw new Error('INVALID rebuild WAL LSN');
    const elapsedMs = endMs - startMs;
    const data: { walBytes: number; indexBytes: number; postBuildTermRelTuples: number } = JSON.parse(owner(`
      SELECT json_build_object('walBytes', pg_wal_lsn_diff('${endLsn}', '${startLsn}'),
        'indexBytes', pg_relation_size('${maintenance}'),
        'postBuildTermRelTuples', (SELECT reltuples FROM pg_class WHERE oid='public.message_search_terms'::regclass));`));
    if (![data.walBytes, data.indexBytes].every(n => Number.isSafeInteger(n) && n > 0) ||
        !Number.isFinite(elapsedMs) || elapsedMs <= 0)
      throw new Error('INVALID rebuild elapsed time, WAL or index size');

    const sample = summarizeRebuildSamples(path, { startMs, endMs, pid: before.pid });
    const log = await logs(), logLines = rebuildLogWindow(log, marker) ?? [];
    const checkpointFailure = rebuildCheckpointFailure(before.checkpointer, after.checkpointer, log, marker);
    const samplingFailure = samplerFailure ?? sample.failure;
    const validity = rebuildValidity(before.maintenance, after.maintenance, checkpointFailure, samplingFailure);
    const workerLog = rebuildWorkerLog(logLines);
    const millions = restoredRows.messageSearchTerms / 1_000_000;
    save('rebuild-index.json', {
      ...capacity, ...validity, ...markers, ...data, elapsedMs,
      checkpointer: { before: before.checkpointer, after: after.checkpointer, reasons: rebuildCheckpointReasons(logLines) },
      temp: { filesDelta: after.temp.temp_files - before.temp.temp_files, bytesDelta: after.temp.temp_bytes - before.temp.temp_bytes,
        logged: rebuildTempLog(logLines) },
      pgStatIoByBackendType: rebuildIoDeltas(before.io, after.io),
      host: { before: hostBefore, after: hostAfter },
      sampler: { file: sampleFile, ...sample, failure: samplingFailure, buildPid: before.pid },
      parallelWorkers: { planned: sample.workersPlanned ?? workerLog.planned ?? 'not available',
        launched: sample.workersLaunched ?? workerLog.launched ?? 'not available' },
      perMillionTermRows: { elapsedMs: elapsedMs / millions, walBytes: data.walBytes / millions,
        label: 'for reading only, not an extrapolation' },
    });
    return validity.failure;
  }, rebuildPostgresArguments);
}
