import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channelId, GATE_ON, holdsFixture, jsonl, traceLines, watermarkLine } from './revocation-holds-fixture.ts';
import { m1Id, m1Plan, type M1Slot } from './revocation-holds-m1-plan.ts';
import { m1Report, m1RunResult, type M1Result } from './revocation-holds-m1-report.ts';
import { sendAdmission } from './revocation-holds-m1-stop.ts';
import { WAIT_BUCKET_MS, type NoticePermitSample } from './revocation-holds-permits.ts';
import { parseTrace } from './revocation-holds-trace.ts';

const slots = m1Plan(false).filter(s => s.cell === 'H2048' && s.step === 12);
const counters = {
  waiting: 0, holding: 0, holding_checked_out: 0, granted: 0, wait_abandoned: 0, wait_count: 0,
  wait_granted_us_total: 0, wait_abandoned_us_total: 0, hold_us_total: 0, pool_wait_us_total: 0, statement_us_total: 0,
  ...Object.fromEntries(WAIT_BUCKET_MS.map(ms => [`wait_le_${ms}_ms`, 0])) as Record<`wait_le_${typeof WAIT_BUCKET_MS[number]}_ms`, number>,
};
const deadlines = { deadline_exits_before_attempt: 0, deadline_exits_after_attempt: 0 };

function measured(slot: M1Slot, attempts = 100, saturated = true, waiter = true) {
  const run = holdsFixture();
  Object.assign(run, { cell: slot.cell, duration: slot.duration, repeat: slot.repeat });
  run.revokedChannels = Array.from({ length: 64 }, (_, i) => channelId(i));
  run.notices = [];
  run.sendTiming!.records = [];
  run.samples = run.samples.map(s => ({ ...s, highWaterMark: s.highWaterMark ? 1536 : 0, retryAttempts: s.serverMs < 42_000 ? 0 : attempts }));
  run.metrics!.revocation_delivered_after_hold = 0;
  run.trace = parseTrace(jsonl([...traceLines(run), watermarkLine(4)]), true);
  run.e6Observation = { requestedMs: 60_000, scoredCutoffAt: 80_000, completed: true };
  run.m1Admission = sendAdmission(slot.cell, { metrics: [], admissionRejected: new Map() }, []);
  run.permits = [40_000, 40_250, 40_500].map((serverMs, i): NoticePermitSample => ({
    serverMs, permits_total: slot.arm, all_pass_in_flight: 0, all_pass_statements: 0, all_pass_us_total: 0,
    retry: { ...counters, ...deadlines, holding: saturated ? slot.arm : slot.arm - 1, waiting: waiter ? 1 : 0,
      granted: i * 10, wait_count: i * 10, wait_abandoned: i, wait_le_5_ms: i * 5, wait_le_50_ms: i * 10,
      hold_us_total: i * 1000, pool_wait_us_total: i * (slot.arm === 9 ? 200 : 300), statement_us_total: i * 600 },
    handoff: { ...counters, ...deadlines }, publish: counters, revoked: counters, scoped: counters,
  }));
  return run;
}

function results(ratios: number[], baseline = 100) {
  return slots.map(slot => m1RunResult(slot, m1Id(slot),
    measured(slot, slot.arm === 9 ? baseline : Math.round(100 * ratios[slot.repeat - 1]))));
}
const reading = (runs: M1Result[]) => m1Report(runs, false).cells[0];

for (const [name, ratios] of [
  ['RESPONDS', [1.10, 1.20, 1.30]], ['NO RESPONSE', [0.90, 1, 1.09]],
  ['WORSE', [0.89, 0.85, 0.8]], ['INCONCLUSIVE', [0.89, 1.09, 1.1]],
] as const) {
  test(`M1 reads ${name} only under the approved three-ratio rule`, () => {
    const runs = results([...ratios]);
    assert.ok(runs.every(run => run.status === 'COMPLETE'), JSON.stringify(runs.map(run => run.status === 'INVALID' ? run.invalidReasons : [])));
    assert.equal(reading(runs).reading, name);
  });
}

test('M1 reports per-pair differences, ranges, efficiency and the pool-wait shift', () => {
  const report = reading(results([1.10, 1.20, 1.30]));
  assert.ok('r1Ratio' in report);
  assert.deepEqual(report.r1Ratio, { min: 1.1, median: 1.2, max: 1.3 });
  assert.ok('deltas' in report);
  assert.deepEqual(report.deltas?.r4, {
    holdUs: { min: 0, median: 0, max: 0 },
    poolWaitUs: { min: 200, median: 200, max: 200 },
    statementUs: { min: 0, median: 0, max: 0 },
    poolWaitShare: { min: 0.3 - 0.2, median: 0.3 - 0.2, max: 0.3 - 0.2 },
  });
  assert.equal(report.waitMovedToPool, true);
  assert.ok(report.efficiency && Math.abs(report.efficiency.median - 0.6) < 1e-10);
});

test('M1 reports NOT READ for missing pairs, a stopped cell, invalid runs or unavailable R1', () => {
  const runs = results([1, 1, 1]);
  const [first, ...rest] = runs;
  assert.equal(reading(rest).reason, 'fewer than three complete pairs');
  assert.equal(reading([{ ...first, status: 'INVALID', invalidReasons: ['fixture'] }, ...rest]).reason, 'INVALID');
  const stopped: M1Result = { ...first, status: 'STOPPED', stop: { rule: 'S1', samples: [] }, baselineContradiction: true };
  const report = m1Report([stopped], false);
  assert.equal(report.cells[0].reason, 'STOPPED');
  assert.equal(report.cells[2].reason, 'cell stopped at the previous step');
  assert.equal(reading(results([1, 1, 1], 0)).reason, 'R1 ratio unavailable');
  assert.equal(m1Report(runs, true).cells[0].reason, 'rehearsal block');
});

test('M1 baseline not saturated is reported when any A arm misses B1 or B2', () => {
  const [slot] = slots;
  for (const [saturated, waiter] of [[false, true], [true, false]]) {
    const resultsWithBaseline = [m1RunResult(slot, m1Id(slot), measured(slot, 100, saturated, waiter)), ...results([1, 1, 1]).slice(1)];
    assert.equal(reading(resultsWithBaseline).reading, 'NOT READ');
    assert.equal(reading(resultsWithBaseline).reason, 'baseline not saturated');
  }
});

test('M1 invalidates every wrong fault-sample permit total, including zero', () => {
  const slot = slots[1];
  for (const permits of [undefined, 9, 0, 15]) {
    const run = measured(slot);
    if (permits === undefined) run.permits = [];
    else run.permits![1].permits_total = permits;
    const result = m1RunResult(slot, m1Id(slot), run);
    assert.equal(result.status, 'INVALID');
    assert.match(result.invalidReasons.join(), /V3/);
  }
  const run = measured(slot);
  run.permits!.push({ ...run.permits![0], serverMs: GATE_ON - 250, permits_total: 9 });
  assert.equal(m1RunResult(slot, m1Id(slot), run).status, 'COMPLETE');
});

test('a malformed fault permit event invalidates the run even when other samples match', () => {
  const slot = slots[1], run = measured(slot);
  run.m1MalformedPermitTimes = [GATE_ON - 250];
  assert.equal(m1RunResult(slot, m1Id(slot), run).status, 'COMPLETE');
  run.m1MalformedPermitTimes.push(GATE_ON + 250);
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.status, 'INVALID');
  assert.match(result.invalidReasons.join(), /malformed notice permit sample/);
});

test('M1 retains registered fixture validity and excludes only retry floors and E6 from inducement', () => {
  const slot = slots[0];
  const run = measured(slot);
  run.targets[0].stallMessages.pop();
  assert.equal(m1RunResult(slot, m1Id(slot), run).status, 'COMPLETE');
  run.setup.bystandersReadyAtStall--;
  run.trace = undefined;
  run.samples = run.samples.map(s => ({ ...s, highWaterMark: 1 }));
  run.e6Observation!.completed = false;
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.status, 'INVALID');
  for (const reason of [/not every socket/, /high-water mark/, /E8/, /did not complete/]) {
    assert.match(result.invalidReasons.join(), reason);
  }
});

test('M1 reports R1 through R11 on a completed run', () => {
  const slot = slots[0], run = measured(slot);
  run.pool.push({ at: 40_200, wallMs: 40_000, fields: { in_use: 20, waiting: 3, acquire_timeout: 0 } });
  run.statements = [5, 10, 15].map(ms => ({ at: 39_998, ms, fallback: false, recheck: true, error: true }));
  run.metrics!.revocation_recheck_errors = 6;
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.status, 'COMPLETE');
  const readouts = result.readouts;
  assert.deepEqual(Object.keys(readouts), Array.from({ length: 11 }, (_, i) => `r${i + 1}`));
  assert.equal(readouts.r1.attempts, 100);
  assert.equal(readouts.r2.saturatedSamples, 3);
  assert.deepEqual(readouts.r3, { retryWaitingShare: 1, waitP50Ms: 5, waitP95Ms: 50, preAttemptDeadlines: 0, waitAbandoned: 2 });
  assert.deepEqual(readouts.r4, { holdUs: 2000, poolWaitUs: 400, statementUs: 1200, poolWaitShare: 0.2 });
  assert.equal(readouts.r5.inUseMax, 20);
  assert.equal(readouts.r5.waitingMedian, 3);
  assert.equal(readouts.r6.relayP95Ms, 15);
  assert.equal(readouts.r6.statementUsPerGrant.retry, 60);
  assert.equal(readouts.r7.recheckErrors, 6);
  assert.equal(readouts.r8.admissionRejections, 0);
  assert.equal(readouts.r9.stallMessagesAfterResumeMin, 120);
  assert.equal(readouts.r10.target, 0);
  assert.equal(readouts.r11?.max, 3);
});
