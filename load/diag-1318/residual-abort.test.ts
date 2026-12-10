import assert from 'node:assert/strict';
import test from 'node:test';
import { checkContainer, checkCosts, checkDiskSpace, checkDrain, checkTick } from './residual-abort.ts';
import { cellRecordingBytes, recording, residualPlan, totalRecordingBytes } from './residual-plan.ts';

test('residual schedule and budgets are fixed before launch', () => {
  assert.equal(residualPlan.label, 'DIAGNOSTIC / NOT EVIDENCE');
  assert.equal(residualPlan.evidence, false);
  assert.deepEqual(residualPlan.maxWalSizeGB, [1, 16, 16, 1, 16, 1, 1, 16]);
  assert.equal(residualPlan.duration, 300);
  assert.equal(residualPlan.planned, 75_000);
  assert.equal(recording.baselineMs, 60_000);
  assert.equal(recording.periodMs, 1000);
  assert.equal(recording.checkpointDrainMs, 180_000);
  assert.equal(cellRecordingBytes, 656 * 2 ** 20);
  assert.equal(totalRecordingBytes, 5248 * 2 ** 20);
});

test('overhead and missing-sample thresholds allow equality and abort above it', () => {
  assert.equal(checkCosts({at: 1, samplerUs: 0}, {at: 10_001, samplerUs: 1_000_000}), 10);
  assert.throws(() => checkCosts({at: 1, samplerUs: 0}, {at: 10_001, samplerUs: 1_000_001}), /CPU exceeded/);
  assert.throws(() => checkCosts({at: 1, samplerUs: 2}, {at: 10_001, samplerUs: 1}), /regressed/);
  checkTick(250, 60, 3, 2);
  assert.throws(() => checkTick(250.01, 60, 0, 0), /jitter/);
  assert.throws(() => checkTick(1, 60, 4, 1), /missing samples exceeded/);
  assert.throws(() => checkTick(1, 10, 3, 3), /consecutive/);
  assert.throws(() => checkTick(1, 19, 1, 0, true), /missing samples exceeded/);
});

test('aborts on disk floor, recorder cap, drain deadline, restart or OOM', () => {
  const running = {RestartCount: 0, State: {Pid: 42, StartedAt: 'now', Running: true, OOMKilled: false, ExitCode: 0}};
  checkDiskSpace(100, 100, recording.rawK6Bytes);
  assert.throws(() => checkDiskSpace(99, 100, 0), /filesystem/);
  assert.throws(() => checkDiskSpace(100, 100, recording.rawK6Bytes + 1), /disk budget/);
  checkDrain(20, 20);
  assert.throws(() => checkDrain(21, 20), /deadline/);
  assert.throws(() => checkContainer(running, {...running, RestartCount: 1}, true), /restarted/);
  assert.throws(() => checkContainer(running, {...running, State: {...running.State, Pid: 43}}, true), /PID changed/);
  assert.throws(() => checkContainer(running, {...running, State: {...running.State, OOMKilled: true}}, true), /OOM/);
  const cleanExit = {...running, State: {...running.State, Pid: 0, Running: false}};
  assert.throws(() => checkContainer(running, cleanExit, false), /stopped/);
  checkContainer(running, cleanExit, true);
  assert.throws(() => checkContainer(running, {...cleanExit, State: {...cleanExit.State, ExitCode: 1}}, true), /stopped/);
});
