import assert from 'node:assert/strict';
import { recording } from './residual-plan.ts';

export type Container = {RestartCount: number; State: {Pid: number; StartedAt: string;
  Running: boolean; OOMKilled: boolean; ExitCode: number}};
export type Cost = {at: number; samplerUs: number};

export function checkContainer(before: Container, current: Container, mayHaveExited: boolean) {
  const a = before.State, b = current.State;
  assert.ok(before.RestartCount === 0 && current.RestartCount === 0 && a.StartedAt === b.StartedAt,
    'container restarted');
  assert.equal(b.OOMKilled, false, 'container OOM');
  assert.ok(b.Running && a.Pid === b.Pid && b.Pid > 0 || mayHaveExited && !b.Running && b.ExitCode === 0,
    'container stopped or PID changed');
}

export function checkCosts(previous: Cost, current: Cost) {
  const elapsedMs = current.at - previous.at, samplerUs = current.samplerUs - previous.samplerUs;
  assert.ok(elapsedMs > 0 && samplerUs >= 0, 'sampler CPU or clock regressed');
  const corePercent = samplerUs / (elapsedMs * 10);
  assert.ok(corePercent <= recording.maxSamplerCorePercent, `sampler CPU exceeded budget: ${corePercent.toFixed(2)}% of one core`);
  return corePercent;
}

export function checkTick(jitterMs: number, total: number, missing: number, consecutive: number, final = false) {
  assert.ok(jitterMs <= recording.maxJitterMs, `sampling jitter exceeded budget: ${jitterMs.toFixed(1)} ms`);
  assert.ok(consecutive < recording.maxConsecutiveMissing, 'too many consecutive missing samples');
  if (final || total >= 60) {
    assert.ok(missing * 100 <= recording.maxMissingPercent * total, 'missing samples exceeded budget');
  }
}

export function checkDrain(now: number, deadline: number) {
  assert.ok(now <= deadline, 'checkpoint drain exceeded its deadline');
}

export function checkDiskSpace(free: number, floor: number, raw: number) {
  assert.ok(free >= floor, 'output filesystem below residual recording reserve');
  assert.ok(raw <= recording.rawK6Bytes, 'raw k6 output exceeded its disk budget');
}
