import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClientOutcome } from './diagnostic-requests.ts';
import { sendTimingRecords, sqlTimerNames, type SendTiming } from './breakdown-timing-records.ts';
import { intervalCoverage, summarizeSendTiming } from './breakdown-timings.ts';

const ns = 1_000_000;
const origin = 1_000_000_000;
const id = 'D-100-r1-baseline-send-1';
const outcome: ClientOutcome = { id, scenario: 'send', at: origin + 100, status: 201, terminal: 'response', durationMs: 100 };
const complete: SendTiming = {
  id, origin_ms: origin, status: 201, request: [0, 100 * ns], fresh: true,
  phases: [
    ['channel_wait', 2 * ns, 10 * ns], ['channel_hold', 10 * ns, 80 * ns],
    ['preparation', 10 * ns, 30 * ns], ['normalisation', 12 * ns, 20 * ns],
    ['search_extraction', 18 * ns, 26 * ns], ['mention_extraction', 26 * ns, 27 * ns],
    ['global_wait', 30 * ns, 35 * ns], ['global_hold', 35 * ns, 80 * ns], ['writer_checkout', 35 * ns, 40 * ns],
    ...sqlTimerNames.map((name, i): SendTiming['phases'][number] => [name, (40 + i) * ns, (41 + i) * ns]),
  ],
};
const window = { start: origin + 20, end: origin + 120 };
const log = (record: SendTiming) => JSON.stringify({ fields: { event: 'send_breakdown_1321', record: JSON.stringify(record) } });

test('Send timer records preserve all 16 SQL steps and ignore unrelated log entries', () => {
  assert.equal(sqlTimerNames.length, 16);
  const invalid = log({ ...complete, phases: [['begin', 1, 0]] });
  assert.deepEqual(sendTimingRecords([log(complete), invalid, 'invalid send_breakdown_1321', 'other']),
    { records: [complete], invalid: 2 });
});

test('Send timers reconcile fresh commits, use exclusive leaves, and clip overlapping requests to the offered window', () => {
  const secondId = 'D-100-r1-baseline-send-32';
  const second: SendTiming = { ...complete, id: secondId, status: 503, fresh: false, request: [30 * ns, 50 * ns], phases: [] };
  const summary = summarizeSendTiming([complete, second], [outcome, { ...outcome, id: secondId, status: 503 }], window, 1, 0);
  assert.equal(summary.valid, true);
  assert.equal(summary.phaseMs.channel_wait.mean, 8);
  assert.deepEqual(summary.phaseMs.channel_hold, { count: 1, mean: 70, p50: 70, p95: 70, p99: 70 });
  assert.equal(summary.phaseMs.global_hold.mean, 45);
  assert.equal(summary.phaseMs.commit.mean, 1);
  assert.equal(summary.childSumMs.mean, 43);
  assert.equal(summary.childOverlapMs.mean, 2);
  assert.equal(summary.unexplainedMs.mean, 27);
  assert.equal(summary.outsideChildrenMs.mean, 29);
  assert.equal(summary.preparationOutsideWorkerMs.mean, 5);
  assert.equal(summary.channelBusyPercent, 60);
  assert.equal(summary.acceptedInWindow, 1);
  assert.deepEqual(summary.requestsInWindow, { sumMs: 100, unionMs: 80, overlapMs: 20, maxConcurrent: 2 });
});

test('adjacent intervals do not overlap and timer validation rejects missing, duplicated or unmatched observations', () => {
  assert.deepEqual(intervalCoverage([[0, ns], [ns, 2 * ns], [ns, ns]]),
    { sumMs: 2, unionMs: 2, overlapMs: 0, maxConcurrent: 1 });
  assert.equal(summarizeSendTiming([{ ...complete, phases: complete.phases.slice(1) }], [outcome], window, 1, 0).valid, false);
  assert.equal(summarizeSendTiming([complete, complete], [outcome], window, 1, 0).valid, false);
  assert.equal(summarizeSendTiming([complete], [{ ...outcome, status: 503 }], window, 1, 0).valid, false);
  assert.equal(summarizeSendTiming([complete], [outcome], window, 2, 0).valid, false);
  assert.equal(summarizeSendTiming([complete], [outcome], window, 1, 1).valid, false);
});
