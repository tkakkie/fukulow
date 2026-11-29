import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channelId, GATE_OFF, GATE_ON } from './revocation-holds-fixture.ts';
import { holdsReasons, holdsValues } from './revocation-holds-floors.ts';
import { measuredM1 as measured, measuredHcap } from './revocation-holds-m1-fixture.ts';
import { m1Id, m1Plan } from './revocation-holds-m1-plan.ts';
import { m1Report, m1RunResult, type M1Result } from './revocation-holds-m1-report.ts';
import { sendAdmission } from './revocation-holds-m1-stop.ts';
import { WAIT_BUCKET_MS } from './revocation-holds-permits.ts';

const slots = m1Plan(false).filter(s => s.cell === 'H2048' && s.step === 12);
const hcapSlots = m1Plan(false).filter(s => s.cell === 'Hcap' && s.step === 12);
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

test('M1 omits the pool-wait shift note when one pair misses ten percentage points', () => {
  const report = reading(slots.map(slot => {
    const run = measured(slot);
    if (slot.arm === 12 && slot.repeat === 2) {
      run.permits!.forEach((sample, i) => { sample.retry.pool_wait_us_total = i * 299; });
    }
    return m1RunResult(slot, m1Id(slot), run);
  }));
  assert.ok('waitMovedToPool' in report);
  assert.equal(report.waitMovedToPool, false);
  assert.equal(report.note, undefined);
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

test('S2 cannot stop a run with wrong permits or an incomplete observation', () => {
  for (const slot of slots.slice(0, 2)) {
    for (const invalid of ['permits', 'observation'] as const) {
      const run = measured(slot);
      run.m1Admission = sendAdmission(slot.cell, { metrics: [], admissionRejected: new Map() }, [{
        sender: 'sender', clientMessageId: 'id', status: 503, error: 'send admission unavailable', startedAt: 1, endedAt: 2,
      }]);
      assert.equal(run.m1Admission.aboveBaseline, true);
      if (invalid === 'permits') run.permits![1].permits_total = 15;
      else run.e6Observation!.completed = false;
      const result = m1RunResult(slot, m1Id(slot), run);
      assert.equal(result.status, 'INVALID');
      assert.match(result.invalidReasons.join(), invalid === 'permits' ? /V3: permits_total/ : /did not complete the observation/);
      assert.equal('baselineContradiction' in result, false);
      const report = m1Report([result], false);
      assert.equal(report.cells[0].reason, 'INVALID');
      assert.equal(report.cells[2].reason, 'fewer than three complete pairs');
    }
  }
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

test('M1 Hcap-long excludes Floor 5 when retired-by-retry holds are below the floor', () => {
  const [slot] = hcapSlots;
  const run = measuredHcap(slot, 1024);
  assert.deepEqual(holdsReasons(run, holdsValues(run)), ['retired by retries 0 < 3072']);
  assert.equal(m1RunResult(slot, m1Id(slot), run).status, 'COMPLETE');
});

test('M1 Hcap keeps the Floor 3 global-cap refusal minimum', () => {
  const [slot] = hcapSlots;
  const result = m1RunResult(slot, m1Id(slot), measuredHcap(slot, 1023));
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalidReasons, ['global-cap refusals 1023 < 1024']);
});

test('M1 keeps Floor 2 when a target proxy shows no stalled backlog', () => {
  const [slot] = slots;
  const run = measured(slot);
  run.targets[0].stall.reads = [];
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalidReasons, ['a target socket shows no stalled backlog']);
});

test('M1 invalidates an otherwise valid run with a registered gate-edge ambiguity', () => {
  const [slot] = slots;
  const run = measured(slot);
  run.sendTiming!.records.push({ channelId: channelId(0), beforeMs: GATE_OFF, afterMs: GATE_OFF });
  run.notices.push({ socket: 0, channelId: channelId(0), at: GATE_OFF + 100 });
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalidReasons, ['1 revoked-Channel sends indeterminate at a gate edge']);
});

test('M1 invalidates a run missing the S2 admission readout', () => {
  const [slot] = slots;
  const run = measured(slot);
  delete run.m1Admission;
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalidReasons, ['missing S2 admission readout']);
});

test('M1 invalidates null R1 attempts when the fault contains only one holds sample', () => {
  const [slot] = slots;
  const run = measured(slot);
  run.samples = run.samples.filter(sample => sample.serverMs < GATE_ON || sample.serverMs >= GATE_OFF || sample.serverMs === 40_000);
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.readouts?.r1?.attempts, null);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalidReasons, ['R1: no distinct holds samples bracket the counted attempts']);
});

test('M1 invalidates a malformed permit sample with a null timestamp', () => {
  const [slot] = slots;
  const run = measured(slot);
  run.m1MalformedPermitTimes = [null];
  const result = m1RunResult(slot, m1Id(slot), run);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.invalidReasons, ['V3: malformed notice permit sample in the fault or without a usable timestamp']);
});

test('R3 distinguishes p95 overflow from zero waits and explains unavailable deltas', () => {
  const runs = hcapSlots.map(slot => {
    const run = measuredHcap(slot, 1024);
    if (slot.arm === 12 && slot.repeat === 1) {
      run.permits!.forEach((sample, i) => {
        for (const ms of WAIT_BUCKET_MS.filter(ms => ms >= 50)) sample.retry[`wait_le_${ms}_ms`] = i * 9;
      });
    } else if (slot.arm === 12 && slot.repeat === 2) {
      run.permits!.forEach(sample => {
        sample.retry.wait_count = 0;
        for (const ms of WAIT_BUCKET_MS) sample.retry[`wait_le_${ms}_ms`] = 0;
      });
    } else if (slot.arm === 12) {
      const last = run.permits!.at(-1)!;
      for (const ms of WAIT_BUCKET_MS.filter(ms => ms >= 50)) last.retry[`wait_le_${ms}_ms`] = 18;
      last.retry.wait_le_5000_ms = 19;
    }
    return m1RunResult(slot, m1Id(slot), run);
  });
  const b = (block: number) => runs.find(run => run.arm === 12 && run.repeat === block)?.readouts?.r3;
  assert.equal(b(1)?.waitP95Ms, 'overflow');
  assert.equal(b(2)?.waitP95Ms, null);
  assert.equal(b(3)?.waitP95Ms, 5000);
  const report = m1Report(runs, false).cells.find(cell => cell.cell === 'Hcap' && cell.step === 12)!;
  assert.ok('pairs' in report && 'deltas' in report);
  const [overflow, noWaits, lastBucket] = report.pairs.map(pair => {
    assert.ok(pair.complete);
    assert.ok(pair.deltas.r3 && typeof pair.deltas.r3 === 'object');
    return pair.deltas.r3.waitP95Ms;
  });
  const reason = 'not computable: wait percentile exceeds 5000 ms';
  assert.equal(overflow, reason);
  assert.equal(noWaits, null);
  assert.equal(lastBucket, 4950);
  assert.deepEqual(report.deltas?.r3, {
    retryWaitingShare: { min: 0, median: 0, max: 0 }, waitP50Ms: null, waitP95Ms: reason,
    preAttemptDeadlines: { min: 0, median: 0, max: 0 }, waitAbandoned: { min: 0, median: 0, max: 0 },
  });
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
