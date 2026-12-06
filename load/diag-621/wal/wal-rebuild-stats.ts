import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const ioKeys = ['reads', 'writes', 'extends', 'read_bytes', 'write_bytes', 'extend_bytes'] as const;
type IoTotals = Record<typeof ioKeys[number], number | null>;
type Maintenance = { autovacuum_count: number; autoanalyze_count: number };

export type RebuildStats = {
  pid: number; checkpointer: unknown; maintenance: Maintenance;
  temp: { temp_files: number; temp_bytes: number }; io: Record<string, IoTotals>;
};

export const rebuildStatsSql = `SELECT json_build_object(
  'pid', pg_backend_pid(),
  'checkpointer', (SELECT to_jsonb(c) || jsonb_build_object('checkpointLsn', checkpoint_lsn)
    FROM pg_stat_checkpointer c CROSS JOIN pg_control_checkpoint()),
  'maintenance', (SELECT json_build_object('autovacuum_count', autovacuum_count, 'autoanalyze_count', autoanalyze_count)
    FROM pg_stat_user_tables WHERE relid = 'public.message_search_terms'::regclass),
  'temp', (SELECT json_build_object('temp_files', temp_files, 'temp_bytes', temp_bytes)
    FROM pg_stat_database WHERE datname = current_database()),
  'io', (SELECT json_object_agg(i.backend_type, to_jsonb(i) - 'backend_type') FROM
    (SELECT backend_type, ${ioKeys.map(key => `sum(${key}) AS ${key}`).join(', ')}
     FROM pg_stat_io GROUP BY backend_type) i));`;

export function rebuildValidity(before: Maintenance, after: Maintenance, checkpointFailure?: string, samplerFailure?: string) {
  const maintenance = (['autovacuum_count', 'autoanalyze_count'] as const).map(name => ({
    name, before: before[name], after: after[name], passed: before[name] === after[name],
    detail: before[name] === after[name] ? undefined : `INVALID term table ${name} changed from ${before[name]} to ${after[name]}`,
  }));
  const checks = [
    { name: 'checkpoint', passed: !checkpointFailure, detail: checkpointFailure },
    ...maintenance,
    { name: 'sampler', passed: !samplerFailure, detail: samplerFailure },
  ];
  const failure = checks.flatMap(check => check.detail ?? []).join('. ') || undefined;
  return { validity: failure ? 'INVALID' : 'VALID', failure, checks };
}

export function rebuildIoDeltas(before: RebuildStats['io'], after: RebuildStats['io']) {
  return Object.fromEntries(Object.entries(after).map(([backend, counts]) => [backend,
    Object.fromEntries(ioKeys.map(key => {
      const first = before[backend]?.[key], last = counts[key];
      return [key, first == null || last == null || last < first ? null : last - first];
    }))]));
}

export function hostRebuildStats(device: string) {
  try {
    const row = readFileSync('/proc/diskstats', 'utf8').split('\n').map(line => line.trim().split(/\s+/))
      .find(fields => `${fields[0]}:${fields[1]}` === device);
    // Linux diskstats uses 512-byte sectors even for devices with larger physical sectors.
    const readBytes = Number(row?.[5]) * 512, writeBytes = Number(row?.[9]) * 512;
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const memBytes = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(meminfo)?.[1]) * 1024;
    const cachedBytes = memBytes('Cached'), memAvailableBytes = memBytes('MemAvailable');
    if (![readBytes, writeBytes, cachedBytes, memAvailableBytes].every(Number.isSafeInteger))
      throw new Error('Device or memory counters could not be read');
    return { device, name: row?.[2], readBytes, writeBytes, cachedBytes, memAvailableBytes };
  } catch (error) {
    return { device, unavailable: error instanceof Error ? error.message : String(error) };
  }
}

export function rebuildLogWindow(logs: string, marker: string) {
  const lines = logs.split('\n');
  const start = lines.findIndex(line => line.endsWith(`LOG:  ${marker} start`));
  const end = lines.findIndex(line => line.endsWith(`LOG:  ${marker} end`));
  return start >= 0 && end > start ? lines.slice(start + 1, end) : undefined;
}

export function rebuildCheckpointReasons(lines: readonly string[]) {
  return lines.flatMap(line => {
    const reason = /LOG:\s+checkpoint starting:\s*(.*)$/.exec(line)?.[1]?.trim();
    return reason ? [reason] : [];
  });
}

export function rebuildCheckpointFailure(before: unknown, after: unknown, logs: string, marker: string) {
  const lines = rebuildLogWindow(logs, marker);
  if (!lines) return 'INVALID missing rebuild checkpoint log boundaries';
  // Checkpoint counters can lag a checkpoint that has started but has yet to complete.
  if (!isDeepStrictEqual(before, after) || lines.some(line => /LOG:\s+checkpoint (starting|complete):/.test(line))) {
    const reasons = rebuildCheckpointReasons(lines);
    return `INVALID checkpoint activity during maintenance index rebuild (starting flags: ${reasons.join(', ') || 'unavailable'})`;
  }
}

export function rebuildTempLog(lines: readonly string[]) {
  const sizes = lines.flatMap(line => {
    const bytes = /LOG:\s+temporary file: path ".*", size (\d+)$/.exec(line)?.[1];
    return bytes === undefined ? [] : [Number(bytes)];
  });
  return { files: sizes.length, bytes: sizes.reduce((total, bytes) => total + bytes, 0) };
}

export function rebuildWorkerLog(lines: readonly string[]) {
  const prefix = 'DEBUG:  building index "message_search_terms_maintenance" on table "message_search_terms" ';
  const line = lines.find(line => line.includes(prefix));
  if (line?.endsWith(' serially')) return { planned: 0, launched: 0 };
  const planned = /with request for (\d+) parallel workers$/.exec(line ?? '')?.[1];
  return { planned: planned === undefined ? undefined : Number(planned), launched: undefined };
}
