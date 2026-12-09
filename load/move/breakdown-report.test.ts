import assert from 'node:assert/strict';
import test from 'node:test';
import { controlRates, overheadWindows, samplerWindows } from './breakdown-control.ts';
import { appEvidence } from './diagnostic-evidence.ts';
import { plan } from './plan.ts';
import { breakdownArm, channelQueueCriterion } from './breakdown-summary.ts';
import { renderBreakdown } from './breakdown-report.ts';
import { timerOverhead } from './breakdown-timer-overhead.ts';
import type { ClientOutcome } from './diagnostic-requests.ts';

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
