import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cpuFile } from '../diag-621/c3-observer.ts';

const read = (path: string) => readFileSync(path, 'utf8');
const nums = (raw: string) => raw.trim().split(/\s+/).map(Number);
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0;
const optional = <T>(sample: () => T): T | null => {
  try { return sample(); } catch (error) {
    if (['ENOENT', 'ENODATA', 'EAGAIN', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
};

export function diskstats(raw: string, devices: string[]) {
  const result: Record<string, {name: string; ops: number; ticksMs: number; inFlight: number; queueMs: number}> = {};
  for (const line of raw.trim().split('\n')) {
    const [major, minor, name, ...fields] = line.trim().split(/\s+/);
    const id = major + ':' + minor;
    if (!devices.includes(id)) continue;
    const f = fields.map(Number);
    assert.ok(f.length >= 11 && f.every(nonnegative), 'invalid diskstats counters');
    result[id] = {name, ops: f[0] + f[4], ticksMs: f[3] + f[7], inFlight: f[8], queueMs: f[10]};
  }
  assert.ok(devices.length > 0 && Object.keys(result).length === devices.length, 'PostgreSQL block devices missing from diskstats');
  return result;
}

export function pressure(raw: string) {
  const result: Record<string, number> = {};
  for (const line of raw.trim().split('\n')) {
    const match = /^(some|full) avg10=[\d.]+ avg60=[\d.]+ avg300=[\d.]+ total=(\d+)$/.exec(line);
    assert.ok(match && nonnegative(Number(match[2])), 'invalid PSI counters');
    result[match[1]] = Number(match[2]);
  }
  assert.ok('some' in result, 'missing PSI some counter');
  return result;
}

export function procCpu(raw: string) {
  const cpus: Record<number, number[]> = {};
  for (const [, cpu, counters] of raw.matchAll(/^cpu(\d+) (.+)$/gm)) {
    const values = nums(counters);
    assert.ok(values.length >= 8 && values.every(nonnegative), 'invalid per-core CPU counters');
    cpus[Number(cpu)] = values;
  }
  const runnable = Number(/^procs_running (\d+)$/m.exec(raw)?.[1]);
  assert.ok(Object.keys(cpus).length > 0 && nonnegative(runnable), 'unreadable per-core CPU or runnable count');
  return {cpus, runnable};
}

export function processCpuUs(pid: number, clockTicks: number) {
  const raw = read(`/proc/${pid}/stat`);
  const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
  const ticks = Number(fields[11]) + Number(fields[12]);
  assert.ok(nonnegative(ticks), 'unreadable process CPU time');
  return ticks * 1_000_000 / clockTicks;
}

const namedCounters = (raw: string) => Object.fromEntries(raw.trim().split('\n').map(line => {
  const [key, value] = line.split(/\s+/);
  assert.ok(nonnegative(Number(value)), 'invalid cgroup counters');
  return [key, Number(value)];
}));
export const cgroupDir = (pid: number) => cpuFile(String(pid)).replace(/\/cpu\.stat$/, '');

export function linuxReader(db: string, app: string, client: string) {
  const devices = read(join(db, 'io.stat')).trim().split('\n').map(line => line.split(' ')[0]);
  assert.ok(devices.every(id => /^\d+:\d+$/.test(id)), 'missing PostgreSQL device mapping in io.stat');
  return (clientExited: boolean) => {
    const cpu = procCpu(read('/proc/stat'));
    const perCore = Object.fromEntries(Object.entries(cpu.cpus).map(([id, counters]) => {
      const root = `/sys/devices/system/cpu/cpu${id}`;
      const counter = (path: string) => optional(() => {
        const value = Number(read(join(root, path)).trim());
        assert.ok(nonnegative(value), 'invalid CPU sysfs counter');
        return value;
      });
      return [id, {counters, averageKHz: counter('cpufreq/cpuinfo_avg_freq'),
        scalingKHz: counter('cpufreq/scaling_cur_freq'), coreThrottles: counter('thermal_throttle/core_throttle_count'),
        packageThrottles: counter('thermal_throttle/package_throttle_count')}];
    }));
    const mem = read('/proc/meminfo');
    const swapField = (name: string) => {
      const value = Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, 'm').exec(mem)?.[1]);
      assert.ok(nonnegative(value), 'missing host swap reading');
      return value;
    };
    const container = (dir: string) => {
      const swapBytes = Number(read(join(dir, 'memory.swap.current')).trim());
      assert.ok(nonnegative(swapBytes), 'invalid container swap counter');
      return {swapBytes, cpu: namedCounters(read(join(dir, 'cpu.stat'))), memory: namedCounters(read(join(dir, 'memory.events')))};
    };
    const k6 = clientExited ? null : optional(() => container(client));
    return {devices: diskstats(read('/proc/diskstats'), devices),
      psi: {cpu: pressure(read('/proc/pressure/cpu')), io: pressure(read('/proc/pressure/io')), memory: pressure(read('/proc/pressure/memory'))},
      runnable: cpu.runnable, perCore, swap: {totalKiB: swapField('SwapTotal'), freeKiB: swapField('SwapFree')},
      db: container(db), app: container(app), k6};
  };
}
