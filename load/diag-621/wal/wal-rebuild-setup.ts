import { setTimeout as delay } from 'node:timers/promises';
import { argumentsForPostgres } from '../../search-engines/d3r/manifest.ts';
import { docker } from '../../slice5/stack.ts';
import type { Fixture } from './wal-fixture.ts';

const MiB = 1024 ** 2;
const checkpointSeconds = 3600;
const reloadableOrDefault = /^(max_wal_size|checkpoint_timeout|maintenance_work_mem)=/;
// A command-line max_wal_size would take precedence over ALTER SYSTEM.
export const rebuildPostgresArguments = argumentsForPostgres.filter((arg, i, args) =>
  !reloadableOrDefault.test(arg === '-c' ? args[i + 1] : arg)).concat(
  ['-c', 'checkpoint_timeout=1h', '-c', 'log_temp_files=0', '-c', 'lc_messages=C', '-c', 'log_checkpoints=on']);

export function requiredMaxWalBytes(restoredIndexBytes: number, checkpointCompletionTarget: number) {
  return MiB * Math.max(8 * 1024, Math.ceil(restoredIndexBytes * 2 * (1 + checkpointCompletionTarget) / MiB));
}

type Ceiling = {
  restoredIndexBytes: number; requiredMaxWalBytes: number; effectiveMaxWalBytes: number;
  checkpointTimeoutSeconds: number;
};

export function rebuildSettingsFailure(c: Ceiling, settings: Record<string, string>) {
  if (!Number.isSafeInteger(c.effectiveMaxWalBytes) || c.effectiveMaxWalBytes < c.requiredMaxWalBytes)
    return `Setup failure: effective max_wal_size is ${c.effectiveMaxWalBytes} bytes; requires ${c.requiredMaxWalBytes} bytes`;
  if (c.checkpointTimeoutSeconds !== checkpointSeconds)
    return `Setup failure: effective checkpoint_timeout is ${c.checkpointTimeoutSeconds} seconds; requires 1 h`;
  if (settings.log_checkpoints !== 'on' || settings.logging_collector !== 'off' ||
      settings.log_temp_files !== '0' || settings.autovacuum !== 'off')
    return 'Setup failure: unexpected rebuild logging or autovacuum settings';
}

export function rebuildDiskFailure(freeBytes: number, requiredFreeBytes: number) {
  if (!Number.isSafeInteger(freeBytes) || freeBytes < 0)
    return 'Setup failure: cannot read free bytes on PGDATA filesystem';
  if (freeBytes < requiredFreeBytes)
    return `Setup failure: PGDATA has ${freeBytes} free bytes; requires ${requiredFreeBytes} bytes`;
}

function effectiveSettings(owner: Fixture['owner']) {
  return JSON.parse(owner(`SELECT json_object_agg(name, current_setting(name)) FROM pg_settings
    WHERE name IN ('max_wal_size', 'checkpoint_timeout', 'checkpoint_completion_target', 'maintenance_work_mem',
      'max_parallel_maintenance_workers', 'max_parallel_workers', 'wal_level', 'data_checksums', 'server_version',
      'shared_buffers', 'log_checkpoints', 'logging_collector', 'log_temp_files', 'autovacuum');`)) as Record<string, string>;
}

export async function configureRebuild(owner: Fixture['owner'], restoredIndexBytes: number) {
  if (!Number.isSafeInteger(restoredIndexBytes) || restoredIndexBytes <= 0)
    throw new Error('Setup failure: invalid restored maintenance index size');
  const checkpointCompletionTarget = Number(owner('SHOW checkpoint_completion_target;'));
  const requiredWal = requiredMaxWalBytes(restoredIndexBytes, checkpointCompletionTarget);
  owner(`ALTER SYSTEM SET max_wal_size = '${requiredWal / MiB}MB';`);
  if (owner('SELECT pg_reload_conf();') !== 't') throw new Error('Setup failure: could not reload rebuild PostgreSQL settings');
  const readCeiling = () => Number(owner("SELECT pg_size_bytes(current_setting('max_wal_size'));"));
  let effectiveMaxWalBytes = readCeiling();
  // pg_reload_conf() signals the postmaster but returns before it reloads the file.
  for (let attempt = 0; attempt < 20 && effectiveMaxWalBytes < requiredWal; attempt++) {
    await delay(100);
    effectiveMaxWalBytes = readCeiling();
  }
  const settings = effectiveSettings(owner);
  const checkpointTimeoutSeconds = Number(owner("SELECT setting FROM pg_settings WHERE name = 'checkpoint_timeout';"));
  const ceiling = { restoredIndexBytes, checkpointCompletionTarget, requiredMaxWalBytes: requiredWal, effectiveMaxWalBytes,
    checkpointTimeoutSeconds };
  return { settings, ceiling, failure: rebuildSettingsFailure(ceiling, settings) };
}

export function rebuildDiskCapacity(container: string, { requiredMaxWalBytes, restoredIndexBytes }: Ceiling) {
  const df = docker('exec', container, 'sh', '-ec', 'df -Pk "$PGDATA"');
  const freeBytes = Number(df.split('\n').at(-1)?.trim().split(/\s+/)[3]) * 1024;
  const requiredFreeBytes = requiredMaxWalBytes + 2 * restoredIndexBytes;
  return { freeBytes, requiredFreeBytes, failure: rebuildDiskFailure(freeBytes, requiredFreeBytes) };
}
