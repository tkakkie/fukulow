import { test } from 'node:test';
import assert from 'node:assert/strict';
import { occupancyEdges, waitEdges } from './pool-stats-schema.ts';
import { parseContainerIdentity, subscriptionTiming, type PoolCapture } from './subscriptions-timing.ts';
import { subscriptionReport, type SubscriptionRun } from './subscriptions-record.ts';
import { subscriptionConfig } from './subscriptions-plan.ts';

const epoch = Date.parse('2026-12-02T00:00:00Z');
const id = '0'.repeat(64);
const identity = { id, startedAt: epoch, restartCount: 0 };
const capture: PoolCapture = { before: identity, after: identity };
const burst = { barrierAt: epoch + 400, burstStartAt: epoch + 1050, settledAt: epoch + 1926 };
const encode = (rows: ReturnType<typeof row>[]) => rows.map(value => JSON.stringify(value)).join('\n');
function row(sequence: number, fields: Record<string, unknown> = {}) {
  const elapsed = sequence * 1000;
  return { timestamp: new Date(epoch + elapsed + 5).toISOString(), fields: {
    event: 'pool_stats', version: 2, coverage: 'application_after_connect', uncovered_paths: 'startup_connect,migration_commands',
    interval_ms: 1000, sample_sequence: sequence, sample_elapsed_ms: 1000, sample_started_unix_ms: epoch + elapsed,
    in_use: 0, idle: 20, waiting: 0, checkout_in_use: 0, checkout_in_use_peak: 1,
    acquire_in_flight_peak: 5, peak_counts_valid: true, watermark_bins_json: '[]',
    acquire_timeout: 0, acquire_success: sequence * 20, acquire_closed: 0, acquire_io: 0, acquire_database: 0,
    acquire_other: 0, acquire_cancelled: 0, wait_count: sequence * 20, occupancy_count: sequence,
    ...Object.fromEntries(waitEdges.map(edge => [`wait_le_${edge}_us`, sequence * 20])),
    ...Object.fromEntries(occupancyEdges.map(edge => [`occupancy_le_${edge}`, sequence])),
    ...fields,
  } };
}
const inspect = (startedAt = epoch, restarts = 0) => JSON.stringify([id, new Date(startedAt).toISOString(), restarts]);

test('uses cut maxima and rejects broken coverage', () => {
  assert.deepEqual(parseContainerIdentity(inspect()), identity);
  assert.equal(parseContainerIdentity(inspect(epoch, -1)), undefined);
  assert.equal(parseContainerIdentity('["sensitive",null,1]'), undefined);
  const baseline = row(1, { checkout_in_use_peak: 100, acquire_in_flight_peak: 2000 });
  const closing = row(2, { checkout_in_use_peak: 8, acquire_in_flight_peak: 21 });
  const later = row(3, { checkout_in_use_peak: 100, acquire_in_flight_peak: 300 });
  const peak = subscriptionTiming(encode([baseline, closing, later]), burst, capture).poolPeaks;
  assert.equal(peak.status, 'complete');
  assert.deepEqual(peak.measurements, { checkoutInUsePeak: 8, acquireInFlightPeak: 21,
    interpretation: 'Treat the maxima as exact for the covered cuts and upper bounds for the narrower burst.' });
  assert.deepEqual(peak.window, {
    baseline: { sequence: 1, elapsedMs: 1000, lowerMs: epoch + 1000, upperMs: epoch + 1006 },
    closing: { sequence: 2, elapsedMs: 1000, lowerMs: epoch + 2000, upperMs: epoch + 2006 },
    intervals: 1, beforePaddingMs: 44, afterPaddingMs: 74,
  });

  for (const [rows, source, reason] of [
    [[baseline, row(3)], capture, 'nonconsecutive_cuts'],
    [[baseline, row(2, { sample_sequence: 1 })], capture, 'nonconsecutive_cuts'],
    [[baseline, closing], { before: identity, after: { ...identity, restartCount: 1 } }, 'container_replaced'],
    [[baseline, closing], { before: identity, after: { ...identity, id: '1'.repeat(64) } }, 'container_replaced'],
    [[baseline, closing], { before: identity, after: { ...identity, startedAt: epoch + 1 } }, 'container_replaced'],
    [[baseline, closing], {}, 'container_identity_unavailable'],
    [[baseline, closing], { before: { ...identity, startedAt: epoch + 1001 }, after: { ...identity, startedAt: epoch + 1001 } }, 'cut_predates_container'],
    [[closing, later], capture, 'missing_first_cut'],
    [[baseline, { ...closing, timestamp: new Date(epoch + 990).toISOString() }], capture, 'invalid_cut_span'],
    [[baseline, row(2, { sample_started_unix_ms: 0 })], capture, 'invalid_cut_span'],
    [[baseline, row(2, { sample_elapsed_ms: 800 })], capture, 'inconsistent_cut_clock'],
    [[baseline, { ...closing, timestamp: new Date(epoch + 2101).toISOString() }], capture, 'invalid_cut_span'],
    [[baseline, row(2, { acquire_success: 19 })], capture, 'pool_counter_decrease'],
    [[baseline], capture, 'missing_closing_cut'],
    [[baseline, closing, row(3, { version: 1 })], capture, 'mixed_pool_versions'],
    [[row(1, { version: 3 })], capture, 'invalid_pool_schema'],
    [[row(1, { version: 4 })], capture, 'unknown_pool_version'],
  ] as const) {
    const value = subscriptionTiming(encode([...rows]), burst, source);
    assert.equal(value.poolPeaks.reason, reason, reason);
    assert.equal(value.watermarkTiming.reason, reason, reason);
  }
  const ambiguous = subscriptionTiming(encode([baseline, closing]), { ...burst, settledAt: epoch + 2000 }, capture);
  assert.equal(ambiguous.poolPeaks.reason, 'missing_closing_cut');
  const stale = subscriptionTiming(encode([baseline, { ...row(2, { sample_elapsed_ms: 4500,
    sample_started_unix_ms: epoch + 5500 }), timestamp: new Date(epoch + 5505).toISOString() }]), burst, capture);
  assert.equal(stale.poolPeaks.reason, 'missing_closing_cut');
  for (const fields of [{ peak_counts_valid: false }, { checkout_in_use: 2 }]) {
    const value = subscriptionTiming(encode([baseline, row(2, fields)]), burst, capture);
    assert.equal(value.poolPeaks.reason, 'invalid_peak_counts');
    assert.equal(value.watermarkTiming.status, 'complete');
  }
});

test('v3 subscription evidence brackets only the general pool stream', () => {
  const baseline = row(1, { version: 3, pool: 'general', watermark_bins_json: '[0,5]' });
  const closing = row(2, { version: 3, pool: 'general', checkout_in_use_peak: 7, watermark_bins_json: '[0,9]' });
  const other = row(1, { version: 3, pool: 'send_admitted', checkout_in_use_peak: 100, watermark_bins_json: '[]' });
  const result = subscriptionTiming(encode([baseline, other, closing]), burst, capture);
  assert.equal(result.poolPeaks.measurements?.checkoutInUsePeak, 7);
  assert.equal(result.watermarkTiming.measurements?.series[0].count, 4);
  assert.equal(subscriptionTiming(encode([row(1), closing]), burst, capture).poolPeaks.reason, 'mixed_pool_versions');
  assert.equal(subscriptionTiming(encode([other]), burst, capture).poolPeaks.reason, 'missing_general_pool_rows');
});

test('deltas positional bins and preserves legacy attribution', () => {
  const baseline = row(1, { watermark_bins_json: '[0,5,13,3]' });
  const closing = row(2, { watermark_bins_json: '[0,9,13,4,98,3,503,1]' });
  const log = encode([baseline, closing]);
  const v2 = subscriptionTiming(log, burst, capture);
  assert.equal(v2.watermarkTiming.status, 'complete');
  const stages = v2.watermarkTiming.measurements?.series;
  assert.equal(stages?.length, 36);
  assert.equal(stages?.[0].count, 5);
  assert.deepEqual(stages?.[0].p50, { kind: 'bound', upperUs: 10 });
  assert.deepEqual(stages?.[0].p95, { kind: 'overflow' });
  assert.deepEqual(stages?.[1].p99, { kind: 'empty' });
  assert.equal(stages?.[7].count, 3);
  assert.equal(stages?.[35].stage, 'sql_work');
  assert.equal(stages?.[35].outcome, 'cancelled');

  for (const [payload, reason] of [
    ['[0,4,13,3]', 'watermark_bin_decrease'], ['[0,6]', 'watermark_bin_decrease'],
    ['[0]', 'invalid_watermark_bins'], ['[1,0]', 'invalid_watermark_bins'],
    ['[504,1]', 'invalid_watermark_bins'], ['[1,9007199254740992]', 'invalid_watermark_bins'],
    ['[13,4,0,9]', 'invalid_watermark_bins'], ['[0,9,0,8]', 'invalid_watermark_bins'],
    ['["0",9]', 'invalid_watermark_bins'], ['{"0":9}', 'invalid_watermark_bins'], ['broken', 'invalid_watermark_bins'],
  ]) {
    const duplicate = subscriptionTiming(encode([baseline, row(2, { watermark_bins_json: payload })]), burst, capture);
    assert.equal(duplicate.watermarkTiming.reason, reason, payload);
    assert.equal(duplicate.poolPeaks.status, 'complete');
  }
  const v1 = encode([row(1, { version: 1 }), row(2, { version: 1 })].map(({ timestamp, fields }) => {
    const { sample_started_unix_ms, checkout_in_use, checkout_in_use_peak, acquire_in_flight_peak,
      peak_counts_valid, watermark_bins_json, ...legacy } = fields;
    return { timestamp, fields: legacy } as ReturnType<typeof row>;
  }));
  const versionless = v1.replaceAll('"version":1,', '');
  const run: SubscriptionRun = { ...burst, config: subscriptionConfig({ SUBSCRIPTION_SOCKETS: '1' }),
    timedOut: false, unexpectedEvents: 0,
    records: [{ channel: 0, group: 'spread', upgrade: 'opened', outcome: 'subscribed', sentAt: burst.burstStartAt,
      latencyMs: 876, code: null, handshakeMs: 10, upgradeCode: null, closedAfterSubscribed: null }] };
  const report = (rows: string) => subscriptionReport(run, rows, null, {}, [], {}, undefined, capture);
  const old = report(v1);
  const current = report(log);
  assert.equal(old.watermarkTiming.status, 'legacy_unavailable');
  assert.equal(report(versionless).poolPeaks.status, 'legacy_unavailable');
  assert.deepEqual(current.watermarkTiming, v2.watermarkTiming);
  assert.deepEqual(current.poolPeaks, v2.poolPeaks);
  for (const field of ['app', 'attribution', 'outcomes', 'cpu'] as const) assert.deepEqual(current[field], old[field]);
  const malformed = report(encode([baseline, row(2, { watermark_bins_json: '?' })]));
  assert.equal(malformed.watermarkTiming.status, 'incomplete');
  assert.deepEqual(malformed.attribution, old.attribution);
});
