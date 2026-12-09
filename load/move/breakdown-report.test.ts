import assert from 'node:assert/strict';
import test from 'node:test';
import { controlRates, overheadWindows, samplerWindows } from './breakdown-control.ts';
import { appEvidence, dbEvidence, dbSampleIntervalMs } from './diagnostic-evidence.ts';
import { plan, stepId, type Step } from './plan.ts';
import { breakdownArm, channelQueueCriterion } from './breakdown-summary.ts';
import { renderBreakdown } from './breakdown-report.ts';
import { timerOverhead } from './breakdown-timer-overhead.ts';
import type { ClientOutcome } from './diagnostic-requests.ts';
import { diagnosticCounters, type Stream } from './diagnostic-stream.ts';
import type { Outcome } from './metrics.ts';

function capturedArm(readFailures: Exclude<Outcome, 'accepted'>[], sendStatuses: (201 | 500)[] = [201]) {
  const p = { ...plan(true), seconds: 20, sendRate: 0.05, channelRate: 0.35, readerRate: 1 };
  const step: Step = { part: 'D', size: 100, round: 1, arm: 'baseline' };
  const start = 1000, end = start + p.seconds * 1000;
  const lane = (attempted: number) => ({ attempted, accepted: attempted, rejected503: 0, rejected429: 0,
    otherErrors: 0, clientTimeouts: 0, transportErrors: 0, droppedIterations: 0, p95: 1, p99: 1 });
  const lanes = { send: lane(sendStatuses.length), reader: lane(p.seconds + p.drain), channels: lane(7), topics: lane(1) };
  lanes.send.otherErrors = sendStatuses.filter(status => status === 500).length;
  lanes.send.accepted -= lanes.send.otherErrors;
  lanes.channels.accepted -= readFailures.length;
  for (const failure of readFailures) lanes.channels[failure]++;
  const points = (sum: number, count = sum) => ({ sum, count, first: start, last: end });
  const series: Stream['series'] = Object.fromEntries(Object.entries(lanes).map(([name, row]) => [name, {
    ...Object.fromEntries(diagnosticCounters.map(key => [`move_${key}`, points(row[key], row.attempted)])),
    move_success_ms: points(row.accepted), iterations: points(row.attempted),
  }]));
  series.topic0 = { iterations: points(1), move_topic_reads: points(1) };
  const requestDispatches = sendStatuses.map((_, i) => ({ id: `${stepId(step)}-send-${i}`, scenario: 'send' as const, at: start + i }));
  const requestOutcomes = requestDispatches.map((dispatch, i): ClientOutcome =>
    ({ ...dispatch, at: dispatch.at + 1, terminal: 'response', status: sendStatuses[i], durationMs: 1 }));
  const samples = Array.from({ length: 15_000 / dbSampleIntervalMs + 1 }, (_, i) =>
    ({ at: start + i * dbSampleIntervalMs, waits: [] }));
  const clockReading = (at: number) => ({ hostBeforeMs: at, hostAfterMs: at, vmMs: at,
    offsetMs: 0, roundTripMs: 0, readingCount: 3 });
  const snapshot = { at: start, wal: { stats_reset: null }, io: [], info: { dealloc: 0, stats_reset: null },
    settings: Object.fromEntries(['track_io_timing', 'track_wal_io_timing', 'log_lock_waits',
      'compute_query_id', 'pg_stat_statements.track_utility'].map(name => [name, 'on'])) };
  return breakdownArm(p, step, { lanes, started: start, topicReaders: [1],
    scenarioDrops: { send: 0, reader: 0, channels: 0, topic0: 0 } }, {
    since: new Date(start).toISOString(), window: { start, end }, failures: [],
    clock: { start: clockReading(start), end: clockReading(end), wallMs: end - start, monotonicMs: end - start, driftMs: 0 },
    containers: { samples: [], summary: {} },
    app: { ...appEvidence('', undefined, undefined, true), anchorRetained: true, truncationSigns: 0 },
    k6: { stream: { series, invalidPoints: 0, latencies: {} }, invalidRequests: 0, dispatches: {}, vus: [], drops: [],
      completed503: { send: 0, move: 0, channels: 0, reader: 0, topic0: 0, topic1: 0, topic2: 0, topic3: 0 },
      requestDispatches, requestOutcomes },
    postgres: { ...dbEvidence(samples, []), samples, failures: 0, skippedTicks: 0, schedule: samplerWindows(start, false),
      steadyCoverageMs: 15_000, statementsAvailable: false },
  }, {
    before: snapshot, after: { ...snapshot, at: end }, statementCountersIntact: true, failures: [],
    statements: ['COMMIT', 'Message insert'].map((name, i) => ({ step: name, queryId: String(i), topLevel: true,
      calls: 1, totalMs: 1, minMs: 1, maxMs: 1, stddevMs: 0, rows: 1, walBytes: 1 })),
    cost: { calls: samples.length, execMs: 1 }, lock: { retained: true, events: [] }, committed: { count: 1, at: end },
    wal: { wal_bytes: 1 }, io: [{ backend: 'client backend', object: 'relation', context: 'normal', delta: { reads: 1 } }],
  }, undefined, 'stock');
}

test('uncorrelated read 503s and timeouts are a coverage limitation in a complete capture', () => {
  const arm = capturedArm(['rejected503', 'clientTimeouts']);
  assert.deepEqual(arm.coverageLimitations, ['channels: unexplained read failures']);
  assert.deepEqual(arm.captureProblems, []);
});

test('read 429s, transport errors and HTTP 500s make the capture incomplete and appear in the lane table', () => {
  for (const [failure, counts] of [
    ['rejected429', '1 | 0 | 0'], ['transportErrors', '0 | 1 | 0'], ['otherErrors', '0 | 0 | 1'],
  ] as const) {
    const arm = capturedArm(['rejected503', failure]);
    assert.deepEqual(arm.coverageLimitations, [], failure);
    assert.deepEqual(arm.captureProblems, ['channels: unexplained read failures'], failure);
    const report = renderBreakdown('a'.repeat(40), [arm], [], false, []);
    assert.match(report.markdown, /Capture incomplete\. channels: unexplained read failures\./);
    assert.ok(report.markdown.includes('| 503 | Client timeouts | 429 | Transport errors | Other errors |'));
    assert.ok(report.markdown.includes(`| channels | 7 | 5 | 1 | 0 | ${counts} | 0 |`));
  }
});

test('a Send HTTP 500 makes an otherwise complete capture incomplete', () => {
  const arm = capturedArm([], [201, 500]);
  assert.deepEqual(arm.captureProblems, ['Send failures (HTTP 429: 0, transport errors: 0, other errors: 1)']);
  assert.equal(arm.criteria.noSendClientTimeout, 'NOT EVALUATED');
  assert.equal(arm.criteria.channelQueue.status, 'NOT EVALUATED');
  const report = renderBreakdown('a'.repeat(40), [arm], [], false, []);
  assert.match(report.markdown, /Capture incomplete\. Send failures/);
});

test('stock INFO aggregates preserve only the allowlisted queue count without requiring diagnostic HTTP IDs', () => {
  const timestamp = '2026-12-09T00:00:02.000Z';
  const log = [JSON.stringify({ timestamp, fields: { event: 'http_completed' }, span: {
    method: 'POST', route: '/api/v1/orgs/{org}/channels/{id}/messages', status: 503,
  } }), JSON.stringify({ timestamp, fields: { event: 'admission_rejected', kind: 'send_channel_queue', count: 15 } })].join('\n');
  const at = Date.parse(timestamp);
  const result = appEvidence(log, undefined, { start: at - 1, end: at + 1 }, true);
  assert.deepEqual(result.channelQueue, [{ at, count: 15 }]);
  assert.equal(result.invalidLines, 0);
  assert.equal(result.requests.length, 0);
  assert.equal(appEvidence(log).invalidLines, 1);
});

test('stock counts can establish a miss without ascribing every 503 to Channel queue saturation', () => {
  assert.deepEqual(channelQueueCriterion(100, 18, 200, true),
    { status: 'NOT MET', observedCombined: 100, minimumSendQueueFull: 82 });
  assert.equal(channelQueueCriterion(1, 18, 200, true).status, 'NOT EVALUATED');
  assert.equal(channelQueueCriterion(null, 0, 0, false).status, 'NOT EVALUATED');
  assert.equal(channelQueueCriterion(null, 0, 0, true).status, 'MET');
});

test('observer comparison uses completion counts in clipped interiors, with reversed phase order in Move', () => {
  const phases = samplerWindows(0, false);
  assert.deepEqual(phases.map(row => row.on), [true, false, false, true]);
  assert.deepEqual(samplerWindows(0, true).map(row => row.on), [false, true, true, false]);
  const outcome = (at: number, status = 201): ClientOutcome =>
    ({ id: String(at), at, scenario: 'send', terminal: 'response', status, durationMs: 1 });
  const windows = overheadWindows(phases, { start: 2000, end: 62_000 }, [
    outcome(6000), outcome(7000), outcome(20_000), outcome(23_000, 503), outcome(30_000), outcome(37_000), outcome(53_000),
  ]);
  assert.deepEqual(windows.map(row => [row.seconds, row.accepted]), [[3, 1], [5, 1], [5, 1], [5, 1]]);
  assert.deepEqual(controlRates(windows), { on: 0.25, off: 0.2, relativeChangePercent: 25 });
});

test('a missing capture yields diagnostic reports with explicit unknowns, never an evidence verdict', () => {
  const arm = breakdownArm(plan(false), { part: 'D', size: 100, round: 1, arm: 'baseline' });
  const report = renderBreakdown('a'.repeat(40), [arm], ['D-100-r1-move'], false, []);
  assert.equal(report.json.evidence, false);
  assert.equal(report.json.mode, 'DIAGNOSTIC');
  assert.equal(arm.capacity.perAcceptedMs, null);
  assert.equal(arm.criteria.perChannelUtilisationBelow100Percent, 'NOT EVALUATED');
  assert.match(report.markdown, /DIAGNOSTIC \/ NOT EVIDENCE/);
  assert.match(report.markdown, /admitted_work \| unavailable \| unavailable \| unavailable \| unavailable \| unavailable/);
  assert.match(report.markdown, /Skipped arms D-100-r1-move/);
});

test('timer overhead pairs stock and timed rates by workload and leaves an incomplete pair unevaluated', () => {
  const base = breakdownArm(plan(false), { part: 'D', size: 100, round: 1, arm: 'baseline' });
  const stock = { ...base, timers: 'stock' as const, captureProblems: [],
    capacity: { ...base.capacity, perSecond: 80, perAcceptedMs: 12.5 } };
  const timed = { ...base, timers: 'timed' as const, captureProblems: [],
    capacity: { ...base.capacity, perSecond: 64, perAcceptedMs: 15.625 } };
  const [baseline, move] = timerOverhead([stock, timed]);
  assert.equal(baseline.paired, true);
  assert.equal(baseline.effectiveMsPerAcceptedDelta, 3.125);
  assert.ok(Math.abs(baseline.relativeChangePercent! + 20) < 1e-10);
  assert.equal(move.paired, false);
  assert.equal(move.relativeChangePercent, null);
});
