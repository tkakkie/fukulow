// #530: per-socket outcomes of the subscription burst, summarised for the report. Client-side only: a
// 1011 Close here is never labelled an admission rejection (that is load/subscriptions-attribution.ts).
import { nearestRank } from './harness-core/nearest-rank.ts';
import type { Group } from './subscriptions-plan.ts';

export type Upgrade = 'opened' | 'failed' | 'timeout';
export type Outcome = 'subscribed' | 'close' | 'error' | 'incomplete' | 'not_sent';
/** One socket, as load/subscriptions.ts logs it. Times are generator-clock epoch ms; *Ms are durations. */
export type SocketRecord = {
  channel: number; group: Group; upgrade: Upgrade; handshakeMs: number | null; upgradeCode: number | null;
  sentAt: number | null; outcome: Outcome; code: number | string | null; latencyMs: number | null;
  /** A Close after `subscribed` inside the outcome window. */
  closedAfterSubscribed: number | null;
};
export type Distribution = { count: number; min: number | null; p50: number | null; p90: number | null; p95: number | null;
  p99: number | null; max: number | null; mean: number | null; buckets: [string, number][] };
type Counts = { sockets: number; opened: number; closedBeforeBurst: number; subscribed: number; close1011: number;
  otherCloses: number; errorEvents: number; incomplete: number };

const bucketEdgesMs = [10, 25, 50, 100, 250, 500, 1000, 1500, 2000, 5000, 10000, 30000];

export function distribution(values: readonly number[]): Distribution {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (fraction: number) => nearestRank(sorted, fraction) ?? null;
  const buckets: [string, number][] = bucketEdgesMs.map(edge => [`le_${edge}`, sorted.filter(v => v <= edge).length]);
  buckets.push(['count', sorted.length]);
  return { count: sorted.length, min: sorted[0] ?? null, p50: rank(0.5), p90: rank(0.9), p95: rank(0.95), p99: rank(0.99),
    max: sorted.at(-1) ?? null, mean: sorted.length ? sorted.reduce((sum, v) => sum + v, 0) / sorted.length : null, buckets };
}

const tally = (values: readonly (number | string | null)[]) => values.reduce<Record<string, number>>((counts, value) => {
  const key = String(value);
  counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}, {});

function counts(records: readonly SocketRecord[]): Counts {
  const is = (outcome: Outcome) => records.filter(r => r.outcome === outcome);
  const closes = is('close');
  return { sockets: records.length, opened: records.filter(r => r.upgrade === 'opened').length,
    closedBeforeBurst: records.filter(r => r.upgrade === 'opened' && r.outcome === 'not_sent').length, subscribed: is('subscribed').length,
    close1011: closes.filter(r => r.code === 1011).length, otherCloses: closes.filter(r => r.code !== 1011).length,
    errorEvents: is('error').length, incomplete: is('incomplete').length };
}

export function summarizeOutcomes(records: readonly SocketRecord[]) {
  const sent = records.map(r => r.sentAt).filter((at): at is number => at !== null);
  const latencies = (pick: (r: SocketRecord) => boolean) =>
    distribution(records.filter(pick).map(r => r.latencyMs).filter((ms): ms is number => ms !== null));
  const failed = records.filter(r => r.upgrade !== 'opened');
  return {
    ...counts(records),
    upgradeFailures: failed.length,
    upgradeFailuresByCode: tally(failed.map(r => r.upgrade === 'timeout' ? 'timeout' : r.upgradeCode)),
    launched: sent.length,
    // Measured where the generator hands each subscribe frame to k6, not on the wire.
    launchSpanMs: sent.length ? Math.max(...sent) - Math.min(...sent) : null,
    firstSentAt: sent.length ? Math.min(...sent) : null,
    // Sockets dropped during the barrier hold (e.g. 4008 idle vs 1006 transport) never sent a subscribe frame.
    closedBeforeBurstByCode: tally(records.filter(r => r.upgrade === 'opened' && r.outcome === 'not_sent').map(r => r.code)),
    closesBeforeSubscribedByCode: tally(records.filter(r => r.outcome === 'close').map(r => r.code)),
    errorEventsByCode: tally(records.filter(r => r.outcome === 'error').map(r => r.code)),
    closedAfterSubscribedByCode: tally(records.filter(r => r.closedAfterSubscribed !== null).map(r => r.closedAfterSubscribed)),
    latencyMs: {
      handshake: distribution(records.map(r => r.handshakeMs).filter((ms): ms is number => ms !== null)),
      // Subscribe frame to `subscribed`: includes watermark admission waits, pool waits and SQL.
      subscribed: latencies(r => r.outcome === 'subscribed'),
      close1011: latencies(r => r.outcome === 'close' && r.code === 1011),
      otherCloses: latencies(r => r.outcome === 'close' && r.code !== 1011),
    },
    groups: { concentrated: counts(records.filter(r => r.group === 'concentrated')), spread: counts(records.filter(r => r.group === 'spread')) },
  };
}
export type OutcomeSummary = ReturnType<typeof summarizeOutcomes>;

/** Client-visible 1011 Closes in the window, before or after `subscribed`. */
export function client1011(summary: OutcomeSummary): number {
  return summary.close1011 + (summary.closedAfterSubscribedByCode['1011'] ?? 0);
}
