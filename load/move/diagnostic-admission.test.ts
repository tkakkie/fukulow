import assert from 'node:assert/strict';
import { test } from 'node:test';
import { counters, waits } from '../pool-stats-schema.ts';
import { admissionEvidence } from './diagnostic-admission.ts';
import { appEvidence } from './diagnostic-evidence.ts';
import { channelList503Reasons } from './diagnostic-requests.ts';
import { retainedAppLog } from './diagnostic.ts';

const at = Date.parse('2026-12-04T10:00:00Z');
const stamp = (ms: number) => new Date(ms).toISOString();
const event = (ms: number, fields: object, span?: object) => JSON.stringify({ timestamp: stamp(ms), fields, span });
const window = { start: at + 500, end: at + 3500 };
const organizations = { partD: 'part-d', reader: 'reader' };

function aggregates(sequence: number) {
  const sample = { interval_ms: 1000, sample_sequence: sequence, sample_elapsed_ms: 1000 };
  const end = at + sequence * 1000;
  return [
    ...['general', 'send_preflight', 'send_admitted'].map((pool, i) => event(end, {
      ...Object.fromEntries(counters.map(key => [key, 0])),
      ...sample, event: 'pool_stats', version: 3, pool, coverage: 'application_after_connect',
      uncovered_paths: 'startup_connect,migration_commands', in_use: 1, idle: 1, waiting: 0,
      checkout_in_use: 1, checkout_in_use_peak: 1, acquire_in_flight_peak: 1,
      sample_started_unix_ms: end, peak_counts_valid: true, watermark_bins_json: '{}',
      ...Object.fromEntries(waits.map((key, index) => [key, ([50, 85, 90, 97, 99][index] ?? 100) * sequence * (i + 1)])),
      wait_count: 100 * sequence * (i + 1),
    })),
    event(end, { ...sample, event: 'channel_list_admission', version: 1, running_peak: 6, waiting_peak: 9,
      admitted_immediate: 200 * sequence, admitted_after_wait: 250 * sequence, expired: 50 * sequence,
      cancelled_waiters: 31 * sequence, granted_then_dropped: 17 * sequence, wait_count: 348 * sequence,
      ...Object.fromEntries(waits.map(key => [key, 348 * sequence])),
    }),
  ];
}

test('candidate admission uses retained cumulative samples for each pool and Channel-list admissions', () => {
  const lines = [1, 2, 3, 4].flatMap(aggregates).map(line => `${JSON.parse(line).timestamp} ${line}`);
  const anchor = { at: at - 1000, line: `${stamp(at - 1000)} {"fields":{"event":"ready"}}` };
  const app = retainedAppLog([anchor.line, ...lines].join('\n'), anchor, { start: at, end: at + 4000 }, organizations);
  assert.equal(app.anchorRetained, true);
  assert.equal(app.invalidLines, 0);
  assert.equal(app.poolStats.length, 12);
  assert.equal(app.channelListAdmission.length, 4);
  const result = admissionEvidence(true, app, window);
  assert.equal(result.status, 'applicable');
  if (result.status !== 'applicable') return;
  const sampleWindow = { start: at + 1000, end: at + 3000 };
  assert.deepEqual(result.pools.send_admitted, {
    window: sampleWindow, acquires: 600, p50Us: 100, p95Us: 5000, p99Us: 10000, waitedOver1ms: 60,
  });
  assert.equal(result.pools.general?.acquires, 200);
  assert.equal(result.pools.send_preflight?.acquires, 400);
  assert.deepEqual(result.channelList, { window: sampleWindow, elapsedMs: 2000, admitted: 900, admittedPerSecond: 450 });
});

test('baseline telemetry is not applicable, and missing candidate intervals stay unavailable', () => {
  const legacy = appEvidence(event(at + 1000, { event: 'pool_stats', version: 2 }));
  assert.equal(legacy.invalidLines, 0);
  assert.deepEqual(admissionEvidence(false, legacy, window), { status: 'not applicable' });
  const gap = appEvidence([1, 3].flatMap(aggregates).join('\n'));
  assert.deepEqual(admissionEvidence(true, gap, window), {
    status: 'applicable', pools: { general: null, send_preflight: null, send_admitted: null }, channelList: null,
  });
  assert.equal(appEvidence(event(at + 1000, { event: 'pool_stats', version: 3 })).invalidLines, 1);
  for (const version of [undefined, 4, 'x']) assert.equal(appEvidence(event(at + 1000, { event: 'pool_stats', version })).invalidLines, 1);
  assert.equal(appEvidence(event(at + 1000, { event: 'channel_list_admission', version: 1 })).invalidLines, 1);
});

test('candidate request outcomes retain the new 503 reason on the corresponding lane', () => {
  const send = (reason: string) => event(at + 1000, { event: 'http_completed' }, {
    method: 'POST', route: '/api/v1/orgs/{org}/channels/{id}/messages',
    status: 503, diagnostic_id: 'D-100-r1-baseline-send-0', diagnostic_reason: reason,
  });
  const lists = channelList503Reasons.map((reason, i) => {
    const lane = i % 2 === 0 ? 'channels' : 'reader';
    const organization = lane === 'channels' ? organizations.partD : organizations.reader;
    return event(at + 1500, { event: 'http_completed' }, {
      method: 'GET', route: '/api/v1/orgs/{org}/channels', status: 503,
      diagnostic_id: `D-100-r1-baseline-${lane}-${i}`, diagnostic_reason: reason, diagnostic_organization: organization,
    });
  });
  const app = appEvidence([send('send_preflight_pool'), ...lists, send('channel_list_global_queue')].join('\n'), organizations);
  assert.equal(app.invalidLines, 1);
  assert.equal(app.byLane.send.reasons.send_preflight_pool, 1);
  assert.deepEqual(app.unavailable.map(row => [row.lane, row.reason]), [
    ['send', 'send_preflight_pool'], ...channelList503Reasons.map((reason, i) => [i % 2 === 0 ? 'channels' : 'reader', reason]),
  ]);
});
