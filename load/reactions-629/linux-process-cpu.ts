import { readFileSync, readdirSync } from 'node:fs';
import { checkBudget, type CommandBudget } from './bounded-exec.ts';

export type ProcStat = { pid: number; parent: number; command: string; ticks: number; start: number };
type ProcRow = ProcStat & { cgroup: string };
type CpuUse = { pid: number; command: string; cpu: number };
type CpuTicks = Pick<ProcStat, 'pid' | 'start' | 'command' | 'ticks'>;
export type CpuInterval = {
  intervalMs: number; clockTicksPerSecond: number; foreign: readonly CpuTicks[]; kernel: readonly CpuTicks[];
};

function cpuRates(rows: Iterable<CpuTicks>, hz: number, intervalMs: number): CpuUse[] {
  return Array.from(rows, ({ pid, command, ticks }) => ({ pid, command, cpu: ticks * 100_000 / (hz * intervalMs) }))
    .sort((a, b) => b.cpu - a.cpu);
}

export function poolCpuIntervals(intervals: readonly [CpuInterval, CpuInterval]) {
  const [first, second] = intervals;
  const hz = first.clockTicksPerSecond;
  if (second.clockTicksPerSecond !== hz) throw new Error('Linux clock tick rate changed during WebSocket block');
  const intervalMs = first.intervalMs + second.intervalMs;
  const pool = (kind: 'foreign' | 'kernel') => {
    const totals = new Map<string, CpuTicks>();
    for (const interval of intervals) {
      for (const row of interval[kind]) {
        const id = `${row.pid}/${row.start}`;
        totals.set(id, { ...row, ticks: (totals.get(id)?.ticks ?? 0) + row.ticks });
      }
    }
    return cpuRates(totals.values(), hz, intervalMs);
  };
  return { intervalMs, clockTicksPerSecond: hz, foreign: pool('foreign'), kernel: pool('kernel') };
}

export function parseProcessStat(raw: string): ProcStat {
  // comm is parenthesized and can itself contain spaces, newlines and closing parentheses.
  const match = /^(\d+) \(([\s\S]*)\) [A-Za-z] (.*)\s*$/.exec(raw);
  if (!match) throw new Error('Could not parse /proc process stat');
  const fields = match[3].trim().split(/\s+/);
  const [pid, parent, user, system, start] = [match[1], fields[0], fields[10], fields[11], fields[18]]
    .map(field => /^\d+$/.test(field ?? '') ? Number(field) : NaN);
  if (pid < 1 || ![pid, parent, user, system, start, user + system].every(Number.isSafeInteger))
    throw new Error('Invalid /proc process stat counters');
  return { pid, parent, command: match[2], ticks: user + system, start };
}

export function unifiedCgroup(raw: string) {
  const path = /^0::(\/[^\r\n]*)$/m.exec(raw)?.[1];
  if (!path) throw new Error('Missing cgroup v2 process path');
  return path;
}

export type ProcessSnapshot = { at: number; monoMs: number; scanEndMs: number; bootTicks: number; rows: Map<number, ProcRow> };

export function readProcesses(hz: number, budget: CommandBudget): ProcessSnapshot {
  checkBudget(budget, '/proc process scan');
  const monoMs = budget.now();
  const at = Date.now();
  const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
  if (!Number.isFinite(uptime) || uptime < 0) throw new Error('Invalid /proc uptime');
  const rows = new Map<number, ProcRow>();
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    checkBudget(budget, '/proc process scan');
    try {
      const stat = () => parseProcessStat(readFileSync(`/proc/${name}/stat`, 'utf8'));
      const first = stat();
      const cgroup = readFileSync(`/proc/${name}/cgroup`, 'utf8');
      const last = stat();
      if (first.start === last.start) rows.set(last.pid, { ...last, cgroup: unifiedCgroup(cgroup) });
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  checkBudget(budget, '/proc process scan');
  return { at, monoMs, scanEndMs: budget.now(), bootTicks: Math.round(uptime * hz), rows };
}

// Linux truncates userspace comm to 15 bytes, including containerd-shim-runc-v2.
const dockerProcesses = new Set(['dockerd', 'containerd', 'containerd-shim', 'docker-proxy']);

function hasAncestor(row: ProcRow, rows: ReadonlyMap<number, ProcRow>, matches: (row: ProcRow) => boolean) {
  const visited = new Set<number>();
  for (let current: ProcRow | undefined = row; current && !visited.has(current.pid);) {
    if (matches(current)) return true;
    visited.add(current.pid);
    const parent: ProcRow | undefined = rows.get(current.parent);
    current = parent && parent.start <= current.start ? parent : undefined;
  }
  return false;
}

export function isOwnProcess(row: ProcRow, rows: ReadonlyMap<number, ProcRow>,
  roots: ReadonlyMap<number, number>, armCgroups: readonly string[]) {
  return armCgroups.some(path => row.cgroup === path || row.cgroup.startsWith(path + '/')) ||
    hasAncestor(row, rows, current => roots.get(current.pid) === current.start || dockerProcesses.has(current.command));
}

export function processCpu(before: ProcessSnapshot, after: ProcessSnapshot, hz: number,
  roots: ReadonlyMap<number, number>, armCgroups: readonly string[], recordTicks = false) {
  const intervalMs = after.monoMs - before.monoMs;
  if (!(Number.isFinite(intervalMs) && intervalMs > 0 && Number.isSafeInteger(hz) && hz > 0))
    throw new Error('Invalid /proc CPU sample interval or clock tick rate');
  const kind = (row: ProcRow, { rows }: ProcessSnapshot) => {
    if (hasAncestor(row, rows, p => p.pid === 2 && p.parent === 0 && p.command === 'kthreadd')) return 'kernel';
    return isOwnProcess(row, rows, roots, armCgroups) ? 'own' : 'foreign';
  };
  const foreign: CpuTicks[] = [];
  const kernel: CpuTicks[] = [];
  let vanishedForeign = 0, unmatchedForeign = 0;
  for (const row of before.rows.values()) {
    if (after.rows.get(row.pid)?.start !== row.start && kind(row, before) === 'foreign') vanishedForeign++;
  }
  for (const row of after.rows.values()) {
    const previous = before.rows.get(row.pid);
    const same = previous?.start === row.start ? previous : undefined;
    const currentKind = kind(row, after);
    const previousKind = same && kind(same, before);
    if (currentKind === 'own' && (!same || previousKind === 'own')) continue;
    if (!same && row.start < before.bootTicks) {
      if (currentKind === 'foreign') unmatchedForeign++;
      continue;
    }
    const ticks = row.ticks - (same?.ticks ?? 0);
    if (ticks < 0) throw new Error('Process CPU counters went backwards');
    const target = currentKind === 'kernel' && (!same || previousKind === 'kernel') ? kernel : foreign;
    target.push({ pid: row.pid, start: row.start, command: row.command, ticks });
  }
  const ticks: CpuInterval | undefined = recordTicks ? { intervalMs, clockTicksPerSecond: hz, foreign, kernel } : undefined;
  return { foreign: cpuRates(foreign, hz, intervalMs), kernel: cpuRates(kernel, hz, intervalMs),
    vanishedForeign, unmatchedForeign, intervalMs, ...(ticks && { ticks }) };
}
