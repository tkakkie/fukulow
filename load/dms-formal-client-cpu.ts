import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { sets796 } from './harness-core/frequency-layout.ts';
import { rehearsalMark } from './dms-formal-rehearsal.ts';
import { rehearsalCoreSeconds } from './dms-formal-timing.ts';

type Sample = { tick: number; mono: number; wall: number; counters: number[][] };
const period = 1000;
export const clientCpuBusyPercent = 70;

function counters(text: string) {
  const rows = text.split('\n');
  return sets796.client.map(cpu => {
    const fields = rows.find(line => new RegExp(`^cpu${cpu}\\s`).test(line))?.trim().split(/\s+/).slice(1);
    if (!fields || fields.length < 8 || fields.some(field => !/^\d+$/.test(field) || !Number.isSafeInteger(Number(field)))) {
      throw new Error(`Invalid /proc/stat counters for CPU ${cpu}`);
    }
    return fields.map(Number);
  });
}

export function sampleClientCpu(path: string) {
  const fd = openSync(path, 'wx', 0o600);
  const origin = performance.now();
  let tick = 0;
  let timer: ReturnType<typeof setTimeout>;
  let failure: unknown;
  const samples: Sample[] = [];
  const take = () => {
    try {
      const mono = performance.now();
      const wall = Date.now();
      const sample = { tick, mono, wall, counters: counters(readFileSync('/proc/stat', 'utf8')) };
      writeSync(fd, JSON.stringify({ ...sample, ...rehearsalMark }) + '\n');
      samples.push(sample);
      tick = Math.max(tick + 1, Math.floor((mono - origin) / period) + 1);
      timer = setTimeout(take, Math.max(0, origin + tick * period - performance.now()));
    } catch (error) { failure = error; }
  };
  take();
  return () => {
    clearTimeout(timer);
    closeSync(fd);
    if (failure) throw failure;
    return samples;
  };
}

export function busyShare(samples: Sample[], { from, to }: { from: number; to: number }) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to - from !== rehearsalCoreSeconds * 1000) throw new Error('Unknown rehearsal core');
  if (samples.some((row, i) => !Number.isSafeInteger(row.wall) || !Number.isFinite(row.mono) ||
      !Number.isSafeInteger(row.tick) || (i && (samples[i - 1].wall >= row.wall || samples[i - 1].mono >= row.mono)))) {
    throw new Error('Invalid CPU sample timestamps');
  }
  const first = samples.findLastIndex(row => row.wall <= from);
  const last = samples.findIndex(row => row.wall >= to);
  if (first < 0 || last <= first) throw new Error('CPU samples do not bracket the rehearsal core');
  const edgeSpans = [samples[first + 1].wall - samples[first].wall, samples[last].wall - samples[last - 1].wall];
  const units = BigInt(edgeSpans[0]) * BigInt(edgeSpans[1]);
  const totals = sets796.client.map(() => ({ busy: 0n, ticks: 0n }));
  for (let i = first + 1; i <= last; i++) {
    const a = samples[i - 1], b = samples[i];
    const span = b.wall - a.wall;
    const elapsed = b.mono - a.mono;
    // Match pool sampling's 100 ms tolerance for clock rounding, slew and scheduling pauses.
    if (b.tick !== a.tick + 1 || elapsed >= 2 * period || Math.abs(span - elapsed) > 100) {
      throw new Error('Missing CPU sample or unstable wall clock within the rehearsal core');
    }
    if (a.counters?.length !== totals.length || b.counters?.length !== totals.length) throw new Error('Missing client CPU');
    const overlap = Math.min(b.wall, to) - Math.max(a.wall, from);
    const weight = overlap === span ? units : units * BigInt(overlap) / BigInt(span);
    totals.forEach((total, cpu) => {
      const before = a.counters[cpu], after = b.counters[cpu];
      if (!Array.isArray(before) || !Array.isArray(after) || before.length < 8 || before.length !== after.length ||
          before.some((value, field) => !Number.isSafeInteger(value) || value < 0 ||
              !Number.isSafeInteger(after[field]) || after[field] < value)) throw new Error('Invalid client CPU counters');
      // guest and guest_nice are already included in user and nice.
      const delta = after.slice(0, 8).map((value, field) => value - before[field]);
      const ticks = delta.reduce((sum, value) => sum + value, 0);
      if (!Number.isSafeInteger(ticks) || ticks <= 0) throw new Error('Client CPU counters did not advance');
      total.ticks += weight * BigInt(ticks);
      total.busy += weight * BigInt(ticks - delta[3] - delta[4]);
    });
  }
  const sum = totals.reduce((a, b) => ({
    busy: a.busy * b.ticks + b.busy * a.ticks,
    ticks: a.ticks * b.ticks,
  }), { busy: 0n, ticks: 1n });
  const meanTicks = sum.ticks * BigInt(totals.length);
  return {
    shares: totals.map(total => Number(total.busy) / Number(total.ticks)),
    mean: Number((sum.busy * 10n ** 12n + meanTicks / 2n) / meanTicks) / 10 ** 12,
    withinLimit: 100n * sum.busy <= BigInt(clientCpuBusyPercent) * meanTicks,
  };
}
