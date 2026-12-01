// #530: the subscription-burst section of load/record.ts results.json: parses the generator's report and combines
// it with server aggregates, pool samples and CPU into one evidence object. No pass/fail claim is made here.
import { appEvidence } from './app-evidence.ts';
import { subscriptionTiming, type PoolCapture } from './subscriptions-timing.ts';
import { attribute, parseAggregates, type Aggregate, type AggregateParse } from './subscriptions-attribution.ts';
import { client1011, summarizeOutcomes, type SocketRecord } from './subscriptions-outcomes.ts';
import type { SubscriptionConfig } from './subscriptions-plan.ts';
import type { ResourceSample } from './throughput-summary.ts';

export type SubscriptionRun = { config: SubscriptionConfig; barrierAt: number; burstStartAt: number; settledAt: number;
  timedOut: boolean; unexpectedEvents: number; records: SocketRecord[] };
const outcomes = new Set(['subscribed', 'close', 'error', 'incomplete', 'not_sent']);
const upgrades = new Set(['opened', 'failed', 'timeout']);
const time = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** The `LOAD_SUBSCRIPTIONS` payload, rejected unless it covers every planned socket. */
export function parseSubscriptionRun(text: string): SubscriptionRun {
  const run = JSON.parse(text) as SubscriptionRun;
  if (!run || typeof run !== 'object' || !run.config || !Array.isArray(run.records)) throw new Error('Malformed subscription report');
  if (![run.barrierAt, run.burstStartAt, run.settledAt].every(time)) throw new Error('Subscription report lacks burst times');
  if (run.records.length !== run.config.sockets) throw new Error('Subscription report does not cover every planned socket');
  for (const record of run.records) {
    if (!outcomes.has(record?.outcome) || !upgrades.has(record?.upgrade) || !Number.isSafeInteger(record.channel)) {
      throw new Error('Malformed socket record');
    }
    if (record.outcome !== 'not_sent' && !time(record.sentAt)) throw new Error('Launched socket record lacks sentAt');
  }
  return run;
}

/** cgroup v2 `cpu.stat` usage_usec, or null when the file is not cgroup v2 output. */
export function cgroupUsageUsec(cpuStat: string): number | null {
  const match = cpuStat.match(/^usage_usec (\d+)$/m);
  return match ? Number(match[1]) : null;
}

export type CpuSnapshot = { at: number; usageUsec: Record<string, number | null> };
/** Average cores used per role between two snapshots (100% of one core = 1). */
export function cpuBetween(before: CpuSnapshot | undefined, after: CpuSnapshot | undefined) {
  if (!before || !after || !(after.at > before.at)) return null;
  const wallSeconds = (after.at - before.at) / 1000;
  return { wallSeconds, scope: 'cgroup usage between the measurement markers: marker pauses plus burst and outcome wait',
    cores: Object.fromEntries(Object.keys(before.usageUsec).map(role => {
      const start = before.usageUsec[role], end = after.usageUsec[role];
      return [role, start === null || end === null || end < start ? null : (end - start) / 1e6 / wallSeconds];
    })) };
}

/** docker stats samples taken between two host times, per role. */
export function sampledCpuInWindow(samples: readonly ResourceSample[], names: Record<string, string>, startedAt: number, endedAt: number) {
  const inWindow = samples.filter(sample => { const at = Date.parse(sample.at); return at >= startedAt && at <= endedAt; });
  return Object.fromEntries(Object.entries(names).map(([role, name]) => {
    const values = inWindow.flatMap(sample => sample.rows.filter(row => row.Name === name).map(row => Number.parseFloat(row.CPUPerc)))
      .filter(Number.isFinite);
    return [role, { samples: values.length, maxPercent: values.length ? Math.max(...values) : null,
      meanPercent: values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null }];
  }));
}

const complete = (aggregate: Aggregate) =>
  Object.values(aggregate.admissions).reduce((sum, n) => sum + n, 0) === aggregate.admissionTotal;

/**
 * Polls the app log until it holds a complete aggregate at or after `after` (generator clock), or the timeout passes.
 * The server writes the `metrics` line and each `admission_rejected` line separately, so a read can land mid-flush.
 */
export async function awaitAggregateAfter(readLog: () => string, after: number, timeoutMs: number,
  sleep: (ms: number) => Promise<void>, now: () => number = Date.now): Promise<string> {
  const deadline = now() + timeoutMs;
  for (;;) {
    const log = readLog();
    if (parseAggregates(log).aggregates.some(aggregate => aggregate.at >= after && complete(aggregate)) || now() >= deadline) return log;
    await sleep(2000);
  }
}

/** A failed log read means the aggregates may be incomplete, so it refuses attribution like a parse failure. */
export const withReadError = (parsed: AggregateParse, readError?: string): AggregateParse =>
  readError ? { ...parsed, reasons: [...parsed.reasons, readError] } : parsed;

export type CompetingLoad = { at: string; loadAverage: number[]; otherContainers: number | null };

export function subscriptionReport(run: SubscriptionRun, appLog: string, cpu: ReturnType<typeof cpuBetween>,
  sampledCpu: ReturnType<typeof sampledCpuInWindow>, competingLoad: CompetingLoad[], serverConfig: Record<string, string | null>,
  readError?: string, poolCapture?: PoolCapture) {
  const summary = summarizeOutcomes(run.records);
  const window = { barrierAt: run.barrierAt, burstStartAt: run.burstStartAt, settledAt: run.settledAt };
  return {
    claim: 'none: evidence only, no capacity threshold or pass/fail',
    config: run.config, serverConfig, window, timedOut: run.timedOut, unexpectedEvents: run.unexpectedEvents,
    outcomes: summary,
    attribution: attribute(withReadError(parseAggregates(appLog), readError), window,
      { client1011: client1011(summary), incomplete: summary.incomplete }),
    // Pool samples every second (server/src/database/stats.rs) bracketing burst start to settle.
    app: appEvidence(appLog, run.burstStartAt, run.settledAt, readError),
    ...subscriptionTiming(appLog, window, poolCapture, readError),
    cpu, sampledCpu, competingLoad,
    clock: 'window and aggregate times share the kernel clock of the generator and app containers',
  };
}
