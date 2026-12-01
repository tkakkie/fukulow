import { nearestRank } from './harness-core/nearest-rank.ts';

export const intervalMs = 100;
export const tailMs = 300;
const gapLimitMs = 150;
export const alignmentLimitMs = 10;
const readSpanLimitMs = 10;
export const cpuRoles = ['app', 'db', 'generator'] as const;
export type CpuRoles<T> = Record<(typeof cpuRoles)[number], T>;

export type BurstCpuSample = {
  monotonicMs: number;
  epochMs: number;
  readSpanMs: number;
  usageUsec: CpuRoles<number | null>;
};

export function coresFromDelta(before: number | null, after: number | null, elapsedMs: number) {
  return before === null || after === null || after < before || elapsedMs <= 0
    ? null : (after - before) / (elapsedMs * 1000);
}

export function alignBurst(samples: readonly BurstCpuSample[], firstSendAt: number, settledAt: number) {
  if (!samples.length || settledAt < firstSendAt) return null;
  const anchor = samples[0];
  const offsetMs = anchor.epochMs - anchor.monotonicMs;
  const maxOffsetVariationMs = Math.max(...samples.map(sample =>
    Math.abs(sample.epochMs - sample.monotonicMs - offsetMs)));
  // Date.now() has millisecond resolution on both sides. Include observed offset variation.
  return {
    method: 'shared Linux CLOCK_REALTIME (k6 Date.now and host Date.now), projected onto host hrtime',
    anchor: { epochMs: anchor.epochMs, monotonicMs: anchor.monotonicMs },
    maxOffsetVariationMs,
    uncertaintyMs: 2 + maxOffsetVariationMs,
    limitMs: alignmentLimitMs,
    firstSendMonotonicMs: firstSendAt - offsetMs,
    settledMonotonicMs: settledAt - offsetMs,
  };
}

export function gapStatistics(samples: readonly BurstCpuSample[]) {
  const gaps = samples.slice(1).map((sample, index) => sample.monotonicMs - samples[index].monotonicMs);
  const sorted = gaps.slice().sort((a, b) => a - b);
  return { count: gaps.length, p50Ms: nearestRank(sorted, 0.5) ?? null,
    p99Ms: nearestRank(sorted, 0.99) ?? null, maxMs: sorted.at(-1) ?? null,
    limitMs: gapLimitMs, overLimit: gaps.filter(gap => gap > gapLimitMs).length };
}

export function burstCpuEvidence(samples: readonly BurstCpuSample[],
  window: { firstSendAt: number; settledAt: number } | null, sourceIssue?: string) {
  const alignment = window && alignBurst(samples, window.firstSendAt, window.settledAt);
  const gaps = gapStatistics(samples);
  const insideSampleIndexes: number[] = [];
  const intervals = samples.slice(1).map((sample, index) => {
    const before = samples[index];
    const gap = sample.monotonicMs - before.monotonicMs;
    return { fromSample: index, toSample: index + 1,
      cores: {
        app: coresFromDelta(before.usageUsec.app, sample.usageUsec.app, gap),
        db: coresFromDelta(before.usageUsec.db, sample.usageUsec.db, gap),
        generator: coresFromDelta(before.usageUsec.generator, sample.usageUsec.generator, gap),
      } };
  });
  const issues = sourceIssue ? [sourceIssue] : [];
  if (!alignment) issues.push('missing burst window or clock samples');
  else {
    const { firstSendMonotonicMs: start, settledMonotonicMs: end, uncertaintyMs } = alignment;
    if (uncertaintyMs > alignmentLimitMs) issues.push('wall-to-monotonic alignment uncertainty exceeds 10 ms');
    // Count only frames whose entire read is inside the burst, even at the uncertainty bounds.
    for (const [index, sample] of samples.entries()) {
      if (sample.monotonicMs >= start + uncertaintyMs &&
        sample.monotonicMs + sample.readSpanMs <= end - uncertaintyMs) insideSampleIndexes.push(index);
    }
    const last = samples.at(-1)!;
    if (samples[0].monotonicMs + samples[0].readSpanMs > start - uncertaintyMs ||
      last.monotonicMs < end + uncertaintyMs + tailMs) issues.push('samples do not cover first send through settlement plus tail');
    if (end - start > 2 * intervalMs && !insideSampleIndexes.length) issues.push('no sample inside a burst longer than two intervals');
  }
  if (gaps.overLimit) issues.push('sample gap exceeds 150 ms');
  if (samples.some(sample => sample.readSpanMs > readSpanLimitMs)) issues.push('sample read span exceeds 10 ms');
  if (samples.some(sample => cpuRoles.some(role => sample.usageUsec[role] === null)) ||
    intervals.some(interval => cpuRoles.some(role => interval.cores[role] === null))) issues.push('missing or discontinuous CPU counters');

  const inside = new Set(insideSampleIndexes);
  return { source: 'Linux host cgroup v2 cpu.stat usage_usec', window, alignment, intervalMs, tailMs, gaps, readSpanLimitMs, issues,
    samples, intervals, insideSampleCount: inside.size, insideSampleIndexes,
    insideIntervals: intervals.filter(interval => inside.has(interval.fromSample) && inside.has(interval.toSample)) };
}
