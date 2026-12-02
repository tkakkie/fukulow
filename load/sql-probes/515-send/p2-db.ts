import type { Stack } from '../../slice5/stack.ts';

const settings = {
  log_min_duration_statement: '2ms',
  track_wal_io_timing: 'on',
  track_io_timing: 'on',
  log_lock_waits: 'on',
  deadlock_timeout: '5ms',
  log_parameter_max_length: '0',
} as const;

export const repeatDbOptions = Object.entries(settings).flatMap(([name, value]) => ['-c', `${name}=${value}`]);
export const repeatSettingsSQL = `json_build_object(${Object.keys(settings)
  .flatMap(name => [`'${name}'`, `current_setting('${name}')`]).join(',')}, 'fsync', current_setting('fsync'),
  'track_activities', current_setting('track_activities'), 'wal_sync_method', current_setting('wal_sync_method'))`;

export function verifyRepeatSettings(actual: Record<string, unknown>) {
  if (Object.entries({ ...settings, fsync: 'on', track_activities: 'on' }).some(([key, value]) => actual?.[key] !== value))
    throw new Error('P2 diagnostic PostgreSQL settings did not apply to the app role');
}

export function ioSnapshot(stack: Pick<Stack, 'sql'>) {
  const stats = JSON.parse(stack.sql(`SELECT json_build_object('at',clock_timestamp(),
    'io',(SELECT json_agg(i ORDER BY backend_type,object,context) FROM pg_stat_io i),
    'wal',(SELECT row_to_json(w) FROM pg_stat_wal w));`));
  if (!Array.isArray(stats.io) || !stats.io.some((row: { object: string }) => row.object === 'wal') ||
      !stats.wal?.stats_reset) throw new Error('P2 PostgreSQL I/O or WAL statistics unavailable');
  return stats as { at: string; io: { backend_type: string; object: string; context: string; stats_reset: string }[]; wal: { stats_reset: string } };
}

export function checkIoResets(before: ReturnType<typeof ioSnapshot>, after: ReturnType<typeof ioSnapshot>) {
  const resets = (s: typeof before) => JSON.stringify(s.io.map(row => [row.backend_type, row.object, row.context, row.stats_reset]));
  if (before.wal.stats_reset !== after.wal.stats_reset || resets(before) !== resets(after))
    throw new Error('pg_stat_io or pg_stat_wal statistics reset during the sample');
}
