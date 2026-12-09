import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelDispatchDiagnostic } from './model-dispatch-diagnostic.ts';
import { plannedTimeUs, scheduler, windowUs } from './model-schedule.ts';

const targets = Array.from({length: 177_000}, () => ({kind: 'Edit' as const}));
const signal = new AbortController().signal;

test('the dispatcher records a timer resuming at cutoff and identifies every following unexamined slot', async () => {
  const originUs = 123_000;
  const trace = modelDispatchDiagnostic(targets, originUs);
  const index = targets.length - 2;
  const plannedUs = plannedTimeUs(index, targets.length);
  let now = originUs + plannedUs - 10_000;
  const schedule = scheduler(originUs, targets.length, signal, () => now, async () => {
    now = originUs + windowUs;
  }, trace.check);
  assert.equal(await schedule(index, () => assert.fail('dispatched at cutoff')), undefined);
  trace.stop(index, windowUs + 50, 'cutoff');
  const evidence = trace.artifact();
  assert.equal(evidence.cutoffUs, windowUs);
  assert.deepEqual(evidence.stop, {firstUndispatched: index, atUs: windowUs, reason: 'cutoff'});
  assert.deepEqual(evidence.checks.map(({decision, reason}) => [decision, reason]),
    [['waiting', 'before-due'], ['skipped', 'slot-timer-resumed-at-or-after-cutoff']]);
  assert.deepEqual(evidence.checks[1], {index, kind: 'Edit', plannedUs, dueUs: plannedUs, examinedUs: windowUs,
    decision: 'skipped', reason: 'slot-timer-resumed-at-or-after-cutoff', previousTimer: {fromCheckUs: plannedUs - 10_000, delayMs: 10},
    delayMs: null});
  assert.deepEqual(evidence.remainingSlots, [{index: index + 1, kind: 'Edit', plannedUs: plannedTimeUs(index + 1, targets.length),
    examinedUs: null, decision: 'skipped', reason: 'dispatcher-stopped-cutoff'}]);
});

test('the dispatcher distinguishes a free-session wait crossing the cutoff from a slot timer', async () => {
  const trace = modelDispatchDiagnostic(targets, 0);
  const index = targets.length - 1;
  const schedule = scheduler(0, targets.length, signal, () => windowUs + 5, async () => assert.fail(), trace.check);
  trace.sessionWait(index, windowUs - 50, windowUs + 4);
  assert.equal(await schedule(index), undefined);
  trace.stop(index, windowUs + 9, 'cutoff');
  const evidence = trace.artifact();
  assert.equal(evidence.sessionWaits[0].reason, 'no-free-session');
  assert.equal(evidence.checks[0].reason, 'session-wait-resumed-at-or-after-cutoff');
});
