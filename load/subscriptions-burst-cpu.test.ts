import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alignBurst, burstCpuEvidence, coresFromDelta, gapStatistics, type BurstCpuSample } from './subscriptions-burst-cpu.ts';

const epoch = 1_796_127_292_000;
function sample(monotonicMs: number, offsetMs = 0, readSpanMs = 0): BurstCpuSample {
  return { monotonicMs, epochMs: epoch + monotonicMs + offsetMs, readSpanMs,
    usageUsec: { app: 1500 * monotonicMs, db: 1000 * monotonicMs, generator: 500 * monotonicMs } };
}
const window = (start: number, end: number) => ({ firstSendAt: epoch + start, settledAt: epoch + end });

test('CPU cores use cumulative deltas divided by monotonic elapsed time', () => {
  assert.equal(coresFromDelta(400_000, 550_000, 100), 1.5);
  assert.equal(coresFromDelta(100, 100, 100), 0);
  assert.equal(coresFromDelta(100, 99, 100), null);
  assert.equal(coresFromDelta(null, 99, 100), null);
  assert.equal(coresFromDelta(100, null, 100), null);
  assert.equal(coresFromDelta(100, 200, 0), null);
});

test('burst selection includes only samples and intervals fully inside the aligned window', () => {
  const samples = Array.from({ length: 13 }, (_, i) => sample(i * 100, 0, 1));
  const report = burstCpuEvidence(samples, window(98, 803));
  assert.equal(report.insideSampleCount, 8);
  assert.deepEqual(report.insideSampleIndexes, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(report.insideIntervals.length, 7);
  assert.deepEqual(report.insideIntervals[0], { fromSample: 1, toSample: 2, cores: { app: 1.5, db: 1, generator: 0.5 } });
  assert.equal(report.insideIntervals.at(-1)?.toSample, 8);
  assert.deepEqual(report.issues, []);
  const boundary = burstCpuEvidence(samples, window(99, 802));
  assert.deepEqual(boundary.insideSampleIndexes, [2, 3, 4, 5, 6, 7]);
  for (let phase = 0; phase < 150; phase++) {
    const validCadence = Array.from({ length: 9 }, (_, i) => sample(i * 150, i % 2 * 8, 10));
    assert.ok(burstCpuEvidence(validCadence, window(20 + phase, 221 + phase)).insideSampleCount > 0);
  }
});

test('clock alignment projects the epoch markers and reports observed offset variation', () => {
  const samples = [sample(10, 3), sample(110, 6), sample(210, 1)];
  const alignment = alignBurst(samples, epoch + 50, epoch + 180);
  assert.deepEqual(alignment?.anchor, { epochMs: epoch + 13, monotonicMs: 10 });
  assert.equal(alignment?.firstSendMonotonicMs, 47);
  assert.equal(alignment?.settledMonotonicMs, 177);
  assert.equal(alignment?.uncertaintyMs, 5);
  assert.equal(alignBurst([], epoch + 50, epoch + 180), null);
  assert.equal(alignBurst(samples, epoch + 180, epoch + 50), null);
  assert.ok(burstCpuEvidence([sample(0), sample(100, 20)], window(20, 50)).issues
    .includes('wall-to-monotonic alignment uncertainty exceeds 10 ms'));
});

test('gap statistics use nearest-rank percentiles of achieved monotonic gaps', () => {
  const samples = [sample(0)];
  for (const gap of [200, ...Array<number>(49).fill(90), ...Array<number>(48).fill(100), 99, 140]) {
    samples.push(sample(samples.at(-1)!.monotonicMs + gap));
  }
  assert.deepEqual(gapStatistics(samples), { count: 100, p50Ms: 99, p99Ms: 140, maxMs: 200, limitMs: 150, overLimit: 1 });
  assert.deepEqual(gapStatistics([]), { count: 0, p50Ms: null, p99Ms: null, maxMs: null, limitMs: 150, overLimit: 0 });
});

test('telemetry reports gaps strictly above the fixed bound and missing burst coverage', () => {
  const report = (times: number[]) => burstCpuEvidence(times.map(at => sample(at)), window(25, 235));
  assert.deepEqual(report([0, 150, 250, 350, 450, 550]).issues, []);
  assert.deepEqual(report([0, 151, 250, 350, 450, 550]).issues, ['sample gap exceeds 150 ms']);
  assert.deepEqual(report([0, 250, 350, 450, 550]).issues,
    ['no sample inside a burst longer than two intervals', 'sample gap exceeds 150 ms']);
  assert.deepEqual(report([50, 150, 250, 350, 450, 500]).issues,
    ['samples do not cover first send through settlement plus tail']);
});

test('telemetry reports sample reads strictly longer than 10 ms', () => {
  const report = (readSpanMs: number) => burstCpuEvidence(
    [sample(0), sample(100, 0, readSpanMs), sample(200), sample(300), sample(400)], window(25, 90));
  assert.deepEqual(report(10).issues, []);
  assert.deepEqual(report(11).issues, ['sample read span exceeds 10 ms']);
});

test('telemetry reports a missing counter even without an interval', () => {
  const frame = sample(0);
  frame.usageUsec.db = null;
  assert.deepEqual(burstCpuEvidence([frame], null).issues,
    ['missing burst window or clock samples', 'missing or discontinuous CPU counters']);
});

test('telemetry reports a decreasing counter between samples', () => {
  const samples = [0, 100, 200, 300, 400].map(at => sample(at));
  samples[2].usageUsec.generator = 49_999;
  const report = burstCpuEvidence(samples, window(25, 90));
  assert.deepEqual(report.issues, ['missing or discontinuous CPU counters']);
  assert.deepEqual(report.intervals[1].cores, { app: 1.5, db: 1, generator: null });
});

test('telemetry preserves a source issue with otherwise valid evidence', () => {
  const samples = [0, 100, 200, 300, 400].map(at => sample(at));
  const sourceIssue = 'burst CPU sampler worker failed';
  assert.deepEqual(burstCpuEvidence(samples, window(25, 90), sourceIssue).issues, [sourceIssue]);
});
