import { readFileSync } from 'node:fs';
import { sets796 } from '../../harness-core/frequency-layout.ts';
import { cpuDelta, parseProcStat, type ProcStat } from '../../harness-core/thermal.ts';

export function ioWait(before: ProcStat, after: ProcStat, cpus: readonly number[] = sets796.server) {
  let waitTicks = 0, totalTicks = 0;
  for (const cpu of cpus) {
    const a = before[cpu], b = after[cpu];
    const delta = cpuDelta(a, b);
    if (!delta || !a || !b) return null;
    waitTicks += b[4] - a[4];
    totalTicks += Number(delta.total);
  }
  return totalTicks ? { waitTicks, totalTicks, percent: 100 * waitTicks / totalTicks } : null;
}

export const procCpu = () => parseProcStat(readFileSync('/proc/stat', 'utf8'));

export function parseDiskstats(raw: string) {
  return Object.fromEntries(raw.trim().split('\n').flatMap(line => {
    const [major, minor, name, ...rawFields] = line.trim().split(/\s+/);
    const f = rawFields.map(Number);
    if (!/^\d+$/.test(major) || !/^\d+$/.test(minor) || f.length < 11 ||
      !rawFields.every(field => /^\d+$/.test(field)) || !f.every(Number.isSafeInteger)) return [];
    return [[`${major}:${minor}`, { name, reads: f[0], writes: f[4], inFlight: f[8], ioMs: f[9],
      weightedIoMs: f[10], discards: f[11] ?? null, flushes: f[15] ?? null, flushMs: f[16] ?? null }]] as const;
  }));
}

export function diskDeltas(before: ReturnType<typeof parseDiskstats>, after: typeof before) {
  const delta = (a: number | null, b: number | null) => a === null || b === null || b < a ? null : b - a;
  return Object.fromEntries(Object.entries(after).flatMap(([dev, b]) => {
    const a = before[dev];
    if (!a || a.name !== b.name) return [];
    return [[dev, { name: b.name, reads: delta(a.reads, b.reads), writes: delta(a.writes, b.writes),
      inFlight: b.inFlight, ioMs: delta(a.ioMs, b.ioMs), weightedIoMs: delta(a.weightedIoMs, b.weightedIoMs),
      discards: delta(a.discards, b.discards), flushes: delta(a.flushes, b.flushes), flushMs: delta(a.flushMs, b.flushMs) }]] as const;
  }));
}

export function parseSchedstat(raw: string) {
  const fields = raw.trim().split(/\s+/);
  if (fields.length !== 3 || fields.some(v => !/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))))
    throw new Error('Malformed /proc schedstat');
  const [runtimeNs, runDelayNs, slices] = fields.map(Number);
  return { runtimeNs, runDelayNs, slices };
}
