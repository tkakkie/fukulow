import { waitEdges, waits, type PoolSample } from '../pool-stats-schema.ts';
import type { ChannelListAdmissionSample } from '../channel-list-admission-schema.ts';
import type { appEvidence, Window } from './diagnostic-evidence.ts';

type Sample = { at: number; fields: Record<string, unknown> };

// Aggregate counters are cumulative. Use complete sample intervals inside
// the steady workload, with the first sample as the counter baseline.
function steadySamples<T extends Sample>(samples: T[], window: Window, counters: string[]) {
  const rows = samples.filter(row => row.at >= window.start && row.at <= window.end);
  const first = rows[0], last = rows.at(-1);
  if (!first || !last || first === last) return null;
  for (let i = 1; i < rows.length; i++) {
    const previous = rows[i - 1], current = rows[i];
    if (current.at <= previous.at ||
        current.fields.sample_sequence !== Number(previous.fields.sample_sequence) + 1 ||
        counters.some(key => Number(current.fields[key]) < Number(previous.fields[key]))) return null;
  }
  const elapsedMs = rows.slice(1).reduce((sum, row) => sum + Number(row.fields.sample_elapsed_ms), 0);
  if (!(elapsedMs > 0)) return null;
  return { window: { start: first.at, end: last.at }, elapsedMs,
    delta: (field: string) => Number(last.fields[field]) - Number(first.fields[field]) };
}

function poolWait(samples: PoolSample[], window: Window) {
  const interval = steadySamples(samples, window, [...waits, 'wait_count']);
  if (!interval) return null;
  const acquires = interval.delta('wait_count');
  const cumulative = [...waits.map(interval.delta), acquires];
  if (cumulative.some((count, i) => i > 0 && count < cumulative[i - 1])) return null;
  const percentile = (rank: number) => acquires === 0 ? null :
    waitEdges[cumulative.findIndex(count => count >= Math.ceil(rank * acquires))] ?? '>5000000';
  return { window: interval.window, acquires, p50Us: percentile(0.5), p95Us: percentile(0.95), p99Us: percentile(0.99),
    waitedOver1ms: acquires - interval.delta('wait_le_1000_us') };
}

// Admissions, not completed executions: a request cancelled after its ticket is granted still counts.
function listAdmission(samples: ChannelListAdmissionSample[], window: Window) {
  const interval = steadySamples(samples, window, ['admitted_immediate', 'admitted_after_wait']);
  if (!interval) return null;
  const admitted = interval.delta('admitted_immediate') + interval.delta('admitted_after_wait');
  return { window: interval.window, elapsedMs: interval.elapsedMs, admitted, admittedPerSecond: admitted * 1000 / interval.elapsedMs };
}

export function admissionEvidence(splitPools: boolean, app?: ReturnType<typeof appEvidence> | null, window?: Window) {
  if (!splitPools) return { status: 'not applicable' } as const;
  const poolStats = app?.poolStats ?? [];
  const pools = Object.fromEntries((['general', 'send_preflight', 'send_admitted'] as const).map(pool =>
    [pool, window ? poolWait(poolStats.filter(row => row.pool === pool), window) : null]));
  return { status: 'applicable', pools,
    channelList: window ? listAdmission(app?.channelListAdmission ?? [], window) : null } as const;
}
