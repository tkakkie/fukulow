import { execFileSync } from 'node:child_process';
import { parseSchedstat } from './p2-proc.ts';

type ProcessCpu = ReturnType<typeof parseSchedstat> & { start: string };
type Snapshot = { psql: ProcessCpu; backend: ProcessCpu };
type Unavailable = { status: 'unavailable'; reason: string };
type CpuCost = { status: 'available'; psqlCpuMs: number; backendCpuMs: number } | Unavailable;

function processCpu(stat: string, schedstat: string, pid: string, comm: string): ProcessCpu {
  const end = stat.lastIndexOf(')');
  const start = stat.slice(end + 2).split(/\s+/)[19];
  if (stat.slice(0, end + 1) !== `${pid} (${comm})` || !/^\d+$/.test(start))
    throw new Error(`Unexpected /proc/${pid}/stat for sampler ${comm}`);
  try { return { start, ...parseSchedstat(schedstat) }; }
  catch { throw new Error(`Malformed /proc/${pid}/schedstat for sampler ${comm}`); }
}

export function parseSamplerCpu(raw: string, psql: string, backend: string): Snapshot {
  const [psqlStat, psqlSchedstat, backendStat, backendSchedstat, ...extra] = raw.trim().split('\n');
  if (!backendSchedstat || extra.length) throw new Error('Incomplete or unexpected sampler proc counters');
  return { psql: processCpu(psqlStat, psqlSchedstat, psql, 'psql'),
    backend: processCpu(backendStat, backendSchedstat, backend, 'postgres') };
}

export function readSamplerCpu(db: string, psql?: string, backend?: string): Snapshot | Unavailable {
  if (!psql || !/^[1-9]\d*$/.test(psql))
    return { status: 'unavailable', reason: 'Missing or invalid sampler psql PID' };
  if (!backend || !/^[1-9]\d*$/.test(backend))
    return { status: 'unavailable', reason: 'Missing or invalid sampler PostgreSQL backend PID' };
  try {
    const paths = [psql, backend].flatMap(pid => [`/proc/${pid}/stat`, `/proc/${pid}/schedstat`]);
    const raw = execFileSync('docker', ['exec', db, 'cat', ...paths], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3_000,
    });
    return parseSamplerCpu(raw, psql, backend);
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

export function samplerCpuCost(before: Snapshot | Unavailable, after: Snapshot | Unavailable): CpuCost {
  if ('status' in before) return { ...before, reason: `Before sampling: ${before.reason}` };
  if ('status' in after) return { ...after, reason: `After sampling: ${after.reason}` };
  for (const process of ['psql', 'backend'] as const) {
    const a = before[process], b = after[process];
    if (a.start !== b.start || b.runtimeNs < a.runtimeNs || b.runDelayNs < a.runDelayNs || b.slices < a.slices)
      return { status: 'unavailable', reason: `Sampler ${process} identity changed or schedstat counters went backwards` };
  }
  return { status: 'available', psqlCpuMs: (after.psql.runtimeNs - before.psql.runtimeNs) / 1e6,
    backendCpuMs: (after.backend.runtimeNs - before.backend.runtimeNs) / 1e6 };
}

export function samplerCpuShares(cost: CpuCost, spanMs?: number, postgresRuntimeNs?: number) {
  if (cost.status === 'unavailable') return cost;
  const totalMs = cost.psqlCpuMs + cost.backendCpuMs;
  return { ...cost, oneCpuShare: spanMs && spanMs > 0 ? totalMs / spanMs : null,
    postgresRuntimeShare: postgresRuntimeNs && postgresRuntimeNs > 0 ? 1e6 * totalMs / postgresRuntimeNs : null };
}
