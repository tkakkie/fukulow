// Synthetic measurement evidence for M1 report tests.
import { channelId, holdsFixture, jsonl, memberId, target, traceLines, watermarkLine } from './revocation-holds-fixture.ts';
import type { M1Slot } from './revocation-holds-m1-plan.ts';
import { sendAdmission } from './revocation-holds-m1-stop.ts';
import { WAIT_BUCKET_MS, type NoticePermitSample } from './revocation-holds-permits.ts';
import { CELLS, DURATIONS, GLOBAL_CAP, targetSockets } from './revocation-holds-plan.ts';
import { parseTrace } from './revocation-holds-trace.ts';

const counters = {
  waiting: 0, holding: 0, holding_checked_out: 0, granted: 0, wait_abandoned: 0, wait_count: 0,
  wait_granted_us_total: 0, wait_abandoned_us_total: 0, hold_us_total: 0, pool_wait_us_total: 0, statement_us_total: 0,
  ...Object.fromEntries(WAIT_BUCKET_MS.map(ms => [`wait_le_${ms}_ms`, 0])) as Record<`wait_le_${typeof WAIT_BUCKET_MS[number]}_ms`, number>,
};
const deadlines = { deadline_exits_before_attempt: 0, deadline_exits_after_attempt: 0 };

export function measuredM1(slot: M1Slot, attempts = 100, saturated = true, waiter = true) {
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
      granted: i * 10, wait_count: i * 10, wait_abandoned: i,
      ...Object.fromEntries(WAIT_BUCKET_MS.map(ms => [`wait_le_${ms}_ms`, ms >= 50 ? i * 10 : ms >= 5 ? i * 5 : 0])),
      hold_us_total: i * 1000, pool_wait_us_total: i * (slot.arm === 9 ? 200 : 300), statement_us_total: i * 600 },
    handoff: { ...counters, ...deadlines }, publish: counters, revoked: counters, scoped: counters,
  }));
  return run;
}

export function measuredHcap(slot: M1Slot, refused: number) {
  const run = measuredM1(slot);
  const { accounts, channels } = CELLS.Hcap;
  const release = run.times.pass + DURATIONS.long;
  run.times.gateOff = [release, release];
  run.targets = Array.from({ length: targetSockets('Hcap') }, (_, i) => target(i));
  run.setup.targetsReadyAtStall = run.targets.length;
  run.accounts = Array.from({ length: accounts }, (_, i) => ({ ...run.accounts[0], memberId: memberId(i) }));
  run.samples = run.samples.map(s => ({ ...s, highWaterMark: s.highWaterMark ? GLOBAL_CAP : 0 }));
  run.metrics!.revocation_retired_global_cap = refused;
  const lines = traceLines(run);
  const outcome = JSON.parse(lines[1]);
  let remaining = refused;
  outcome.fields.records = outcome.fields.records.split(',').map((record: string) => {
    const [member, , , ...rest] = record.split(':');
    const count = Math.min(remaining, channels);
    remaining -= count;
    return [member, channels - count, count, ...rest].join(':');
  }).join(',');
  lines[1] = JSON.stringify(outcome);
  run.trace = parseTrace(jsonl([...lines, watermarkLine(4)]), true);
  return run;
}
