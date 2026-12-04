import { counters, nonnegativeInteger, parseProductionPoolLine, type PoolSample } from './pool-stats-schema.ts';
import type { BurstWindow } from './subscriptions-attribution.ts';

export type ContainerIdentity = { id: string; startedAt: number; restartCount: number };
export type PoolCapture = { before?: ContainerIdentity; after?: ContainerIdentity };

export function parseContainerIdentity(inspect: string): ContainerIdentity | undefined {
  try {
    const [id, started, restartCount]: unknown[] = JSON.parse(inspect);
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || typeof started !== 'string' ||
      !nonnegativeInteger(restartCount)) return;
    const startedAt = Date.parse(started);
    if (startedAt > 0) return { id, startedAt, restartCount };
  } catch { /* No usable container identity. */ }
}

const maxPaddingMs = 2000;
const maxClockSkewMs = 100;
const boundsUs = [10, 50, 100, 500, 1000, 5000, 10000, 25000, 50000, 100000, 500000, 1000000, 5000000];
const buckets = boundsUs.length + 1;
const callers = ['subscription_initial', 'subscription_confirmation', 'live_recovery', 'projection'];
const series = [
  ...callers.flatMap(caller => ['channel', 'global'].flatMap(stage =>
    ['acquired', 'expired', 'cancelled'].map(outcome => ({ caller, stage, outcome })))),
  ...callers.slice(0, 2).flatMap(caller => ['pool_acquire', 'sql_work'].flatMap(stage =>
    ['ok', 'error', 'cancelled'].map(outcome => ({ caller, stage, outcome })))),
];

const unavailable = (reason: string, status: 'legacy_unavailable' | 'incomplete' = 'incomplete') =>
  ({ status, reason, window: null, measurements: null });
const bothUnavailable = (reason: string, status?: 'legacy_unavailable') =>
  ({ poolPeaks: unavailable(reason, status), watermarkTiming: unavailable(reason, status) });

function readRows(log: string) {
  const lines: string[] = [];
  const versions = new Set<unknown>();
  for (const line of log.split('\n')) {
    if (!line.includes('pool_stats')) continue;
    try {
      const row = JSON.parse(line.replace(/^\S+\s+(?=\{)/, ''));
      if (row?.fields?.event !== 'pool_stats') continue;
      versions.add(row.fields.version);
      lines.push(line);
    } catch { return { issue: 'malformed_pool_row' } as const; }
  }
  return { lines, versions };
}

type Cut = ReturnType<typeof cut>;
function cut(row: PoolSample) {
  return {
    sequence: Number(row.fields.sample_sequence),
    elapsedMs: Number(row.fields.sample_elapsed_ms),
    lowerMs: Number(row.fields.sample_started_unix_ms),
    upperMs: row.at + 1,
  };
}

function chronology(rows: PoolSample[], cuts: Cut[], capture?: PoolCapture): string | undefined {
  const { before, after } = capture ?? {};
  if (!before || !after) return 'container_identity_unavailable';
  if (before.id !== after.id || before.startedAt !== after.startedAt || before.restartCount !== after.restartCount) {
    return 'container_replaced';
  }
  if (cuts[0].sequence !== 1) return 'missing_first_cut';
  if (cuts[0].lowerMs < before.startedAt) return 'cut_predates_container';
  for (const [index, current] of cuts.entries()) {
    if (current.lowerMs <= 0 || current.elapsedMs <= 0 || current.upperMs <= current.lowerMs ||
      current.upperMs - current.lowerMs > maxClockSkewMs) return 'invalid_cut_span';
    if (!index) continue;
    const previous = cuts[index - 1];
    if (current.sequence !== previous.sequence + 1) return 'nonconsecutive_cuts';
    if (current.lowerMs < previous.upperMs ||
      Math.abs(current.lowerMs - previous.lowerMs - current.elapsedMs) > maxClockSkewMs ||
      Math.abs(current.upperMs - previous.upperMs - current.elapsedMs) > maxClockSkewMs) return 'inconsistent_cut_clock';
    if (counters.some(key => Number(rows[index].fields[key]) < Number(rows[index - 1].fields[key]))) {
      return 'pool_counter_decrease';
    }
  }
}

function decodeBins(text: unknown): number[] | undefined {
  try {
    const values: unknown = JSON.parse(String(text));
    if (!Array.isArray(values) || values.length % 2 !== 0 || values.length > series.length * buckets * 2) return;
    const bins = Array<number>(series.length * buckets).fill(0);
    let last = -1;
    for (let i = 0; i < values.length; i += 2) {
      const index: unknown = values[i], count: unknown = values[i + 1];
      if (!nonnegativeInteger(index) || index <= last || index >= bins.length || !nonnegativeInteger(count) || count === 0) return;
      bins[index] = count;
      last = index;
    }
    return bins;
  } catch { return; }
}

function summarizeBins(delta: number[]) {
  return series.map((label, i) => {
    const histogram = delta.slice(i * buckets, (i + 1) * buckets);
    const count = histogram.reduce((sum, bin) => sum + bin, 0);
    const percentile = (q: number) => {
      if (!count) return { kind: 'empty' };
      const rank = Math.ceil(count * q);
      let seen = 0;
      const index = histogram.findIndex(bin => (seen += bin) >= rank);
      return index < boundsUs.length ? { kind: 'bound', upperUs: boundsUs[index] } : { kind: 'overflow' };
    };
    return { ...label, count, histogram, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
  });
}

export function subscriptionTiming(log: string, burst: BurstWindow, capture?: PoolCapture, readError?: string) {
  if (readError) return bothUnavailable('log_read_failed');
  const parsed = readRows(log);
  if (parsed.issue) return bothUnavailable(parsed.issue);
  const { lines, versions } = parsed;
  if (!lines.length) return bothUnavailable('missing_pool_rows');
  if (versions.size !== 1) return bothUnavailable('mixed_pool_versions');
  if (versions.has(1) || versions.has(undefined)) return bothUnavailable('legacy_pool_version', 'legacy_unavailable');
  if (!versions.has(2) && !versions.has(3)) return bothUnavailable('unknown_pool_version');
  const parsedRows = lines.map(parseProductionPoolLine).filter(row => row !== undefined);
  if (parsedRows.length !== lines.length || parsedRows.some(({ fields }) => fields.coverage !== 'application_after_connect' ||
    fields.uncovered_paths !== 'startup_connect,migration_commands')) return bothUnavailable('invalid_pool_schema');
  const rows = parsedRows.filter(row => row.pool === 'general');
  if (!rows.length) return bothUnavailable('missing_general_pool_rows');
  const cuts = rows.map(cut);
  const issue = chronology(rows, cuts, capture);
  if (issue) return bothUnavailable(issue);
  if (!(burst.barrierAt <= burst.burstStartAt && burst.burstStartAt <= burst.settledAt)) {
    return bothUnavailable('invalid_burst_window');
  }
  const start = cuts.findLastIndex(row => row.upperMs <= burst.burstStartAt);
  const end = cuts.findIndex((row, i) => i > start && row.lowerMs >= burst.settledAt + 1);
  if (start < 0 || burst.burstStartAt - cuts[start].upperMs > maxPaddingMs) return bothUnavailable('missing_baseline');
  if (end < 0 || cuts[end].lowerMs - burst.settledAt > maxPaddingMs) return bothUnavailable('missing_closing_cut');
  const window = { baseline: cuts[start], closing: cuts[end], intervals: end - start,
    beforePaddingMs: burst.burstStartAt - cuts[start].upperMs, afterPaddingMs: cuts[end].lowerMs - burst.settledAt };
  const intervals = rows.slice(start + 1, end + 1).map(row => row.fields);
  const complete = <T>(measurements: T) => ({ status: 'complete' as const, reason: null, window, measurements });
  const poolPeaks = rows.slice(start, end + 1).some(({ fields }) =>
    fields.peak_counts_valid !== true || Number(fields.checkout_in_use_peak) < Number(fields.checkout_in_use))
    ? unavailable('invalid_peak_counts')
    : complete({
      checkoutInUsePeak: Math.max(...intervals.map(f => Number(f.checkout_in_use_peak))),
      acquireInFlightPeak: Math.max(...intervals.map(f => Number(f.acquire_in_flight_peak))),
      interpretation: 'Treat the maxima as exact for the covered cuts and upper bounds for the narrower burst.',
    });
  let previous: number[] | undefined;
  let baseline: number[] | undefined;
  for (const row of rows.slice(start, end + 1)) {
    const bins = decodeBins(row.fields.watermark_bins_json);
    if (!bins || previous?.some((value, i) => bins[i] < value)) {
      return { poolPeaks, watermarkTiming: unavailable(bins ? 'watermark_bin_decrease' : 'invalid_watermark_bins') };
    }
    baseline ??= bins;
    previous = bins;
  }
  const timing = summarizeBins(previous!.map((value, i) => value - baseline![i]));
  return { poolPeaks, watermarkTiming: timing.some(row => !Number.isSafeInteger(row.count))
    ? unavailable('watermark_count_overflow') : complete({
      series: timing, bucketUpperUs: [...boundsUs, null],
      interpretation: 'Each bin has its own effective observation point in the row span. Completions may include work started outside the bracket. Percentiles from separate cohorts cannot be added or subtracted.',
    }) };
}
