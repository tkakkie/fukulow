import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.ts';
import type { HostStability } from './host-profile.ts';
import { beginCapture, beginEndCapture, captureAfter, waitForQuietHost, type HostEvidence } from './quiet-wait.ts';
import { quietWaitEntry, summarizeQuietWaits } from './replay-results.ts';

function fakeClock() {
  let now = 0;
  return { now: () => now, delay: async (ms: number) => { now += ms; } };
}

const spotlight = { pid: 42, cpu: 35, command: 'mds' };

function fakeMac(read: () => number, isQuiet: (at: number) => boolean): HostStability {
  return {
    name: 'Mac',
    async capture() {
      const at = read();
      const quiet = isQuiet(at);
      return {
        at, quiet, load: [0, 0, 0], hostCpus: 8, loadPerCpu: 0,
        thermal: 'Thermal_Level = 0\nPerformance_Level = 0\nCPU_Speed_Limit = 100\nCPU_Scheduler_Limit = 100',
        dockerInfo: {}, dockerPinned: true, foreignContainers: [], missingContainers: [],
        maxForeignProcessCpu: quiet ? 0 : spotlight.cpu, totalForeignCpu: quiet ? 0 : spotlight.cpu,
        busiestForeignProcesses: quiet ? [] : [spotlight],
      };
    },
  };
}

test('waits through a transient spike and saves all samples and the elapsed wait', async () => {
  const clock = fakeClock();
  const host = fakeMac(clock.now, at => at >= 3_000);
  const saved: HostEvidence[] = [];
  const evidence = await waitForQuietHost(host, value => saved.push(value), {}, clock);
  assert.deepEqual(saved, [evidence]);
  assert.deepEqual(evidence.before.map(({ at, quiet }) => [at, quiet]), [
    [2_000, false], [3_000, true], [4_000, true], [5_000, true],
  ]);
  assert.deepEqual(evidence.quietWait, {
    startedAtMs: evidence.timeOriginMs, endedAtMs: evidence.timeOriginMs + 5_000, durationMs: 5_000,
    nonQuietSamples: 1, boundHit: false, sessionWindowRealignments: 0,
  });
  const entry = quietWaitEntry('block-host.json', evidence);
  assert.deepEqual(entry.busiestForeignProcesses, [{ at: 2_000, process: spotlight }]);
  assert.deepEqual(summarizeQuietWaits([entry, { ...entry, durationMs: 7_000 }]), {
    count: 2, totalMs: 12_000, maxMs: 7_000, entries: [entry, { ...entry, durationMs: 7_000 }],
  });
});

test('a non-quiet sample in the middle resets the consecutive count', async () => {
  const clock = fakeClock();
  const host = fakeMac(clock.now, at => at !== 4_000);
  const evidence = await waitForQuietHost(host, () => {}, {}, clock);
  assert.deepEqual(evidence.before.map(sample => sample.quiet), [true, true, false, true, true, true]);
  assert.equal(evidence.quietWait.durationMs, 7_000);
});

test('never-quiet host fails at the bound with the failed wait evidence', async () => {
  const clock = fakeClock();
  const saved: HostEvidence[] = [];
  const host = fakeMac(clock.now, () => false);
  await assert.rejects(waitForQuietHost(host, value => saved.push(value), {}, clock),
    { message: 'Mac was outside the preregistered quiet window' });
  const { maxQuietWaitMs, settleMs, quietSampleSpacingMs } = config.replay.stabilization;
  assert.equal(clock.now(), maxQuietWaitMs);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].quietWait.durationMs, maxQuietWaitMs);
  assert.equal(saved[0].quietWait.boundHit, true);
  assert.equal(saved[0].quietWait.nonQuietSamples, (maxQuietWaitMs - settleMs) / quietSampleSpacingMs);
  assert.equal(saved[0].before.length, saved[0].quietWait.nonQuietSamples);
});

test('aborting a quiet wait saves the samples collected before cancellation', async () => {
  const clock = fakeClock();
  const controller = new AbortController();
  const { signal } = controller;
  const saved: HostEvidence[] = [];
  const host = fakeMac(clock.now, () => false);
  await assert.rejects(waitForQuietHost(host, value => saved.push(value), { signal }, {
    now: clock.now,
    delay: ms => {
      if (clock.now() === 0) return clock.delay(ms);
      setImmediate(() => controller.abort());
      return delay(ms, undefined, { signal });
    },
  }), { name: 'AbortError' });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].before.length, 1);
  assert.equal(saved[0].quietWait.boundHit, false);
});

const sessionCalls = (now: number) => 1 + Math.floor((now + 29_000) / 30_000);

test('WebSocket first pass settles before taking three quiet samples', async () => {
  const clock = fakeClock();
  const host = fakeMac(clock.now, () => true);
  const evidence = await waitForQuietHost(host, () => {}, { sessionRecheckCalls: () => sessionCalls(clock.now()) }, clock);
  assert.equal(evidence.sessionWindow?.openAt, 6_000);
  assert.equal(evidence.quietWait.sessionWindowRealignments, 0);
  assert.equal(clock.now(), 6_000);
  assert.deepEqual(evidence.before.map(sample => sample.at), [3_000, 4_000, 5_000]);
});

test('WebSocket waits for a fresh recheck after a long spike and qualifies again', async () => {
  const clock = fakeClock();
  const host = fakeMac(clock.now, at => at >= 24_000 && at !== 32_000);
  const evidence = await waitForQuietHost(host, () => {}, { sessionRecheckCalls: () => sessionCalls(clock.now()) }, clock);
  assert.deepEqual(evidence.sessionWindow, { observedAt: 31_000, openAt: 36_000, closeAt: 55_750, calls: 3 });
  assert.equal(evidence.quietWait.sessionWindowRealignments, 1);
  assert.equal(evidence.quietWait.durationMs, 36_000);
  assert.equal(evidence.quietWait.nonQuietSamples, 22);
  assert.deepEqual(evidence.before.slice(-8).map(({ at, quiet }) => [at, quiet]), [
    [24_000, true], [25_000, true], [26_000, true],
    [31_000, true], [32_000, false], [33_000, true], [34_000, true], [35_000, true],
  ]);
});

test('WebSocket samples until the opening margin after realignment and catches a late spike', async () => {
  const clock = fakeClock();
  const host = fakeMac(clock.now, at => at >= 24_000 && at !== 34_000);
  const evidence = await waitForQuietHost(host, () => {}, { sessionRecheckCalls: () => sessionCalls(clock.now()) }, clock);
  assert.deepEqual(evidence.sessionWindow, { observedAt: 61_000, openAt: 66_000, closeAt: 85_750, calls: 4 });
  assert.equal(evidence.quietWait.sessionWindowRealignments, 2);
  assert.equal(evidence.quietWait.durationMs, 66_000);
  assert.deepEqual(evidence.before.slice(-10).map(({ at, quiet }) => [at, quiet]), [
    [31_000, true], [32_000, true], [33_000, true], [34_000, false], [35_000, true],
    [61_000, true], [62_000, true], [63_000, true], [64_000, true], [65_000, true],
  ]);
});

test('WebSocket realignment shares the original deadline even when the host eventually goes quiet', async () => {
  const clock = fakeClock();
  const saved: HostEvidence[] = [];
  const host = fakeMac(clock.now, at => at >= 115_000);
  await assert.rejects(waitForQuietHost(host, value => saved.push(value),
    { sessionRecheckCalls: () => sessionCalls(clock.now()) }, clock), /Mac was outside the preregistered quiet window/);
  assert.equal(clock.now(), config.replay.stabilization.maxQuietWaitMs);
  assert.equal(saved[0].quietWait.boundHit, true);
  assert.equal(saved[0].quietWait.sessionWindowRealignments, 1);
  assert.deepEqual(saved[0].before.slice(-3).map(sample => sample.at), [115_000, 116_000, 117_000]);
});

test('Ubuntu qualifies on the first WebSocket Session window with 300 ms of opening margin', async () => {
  const clock = fakeClock();
  const host = { ...fakeMac(clock.now, () => true), name: 'Ubuntu' as const, captureEnd: async () => assert.fail(),
    captureStart: () => assert.fail(), capturePoint: async () => assert.fail() };
  const capture = host.capture;
  let lastCheckFinishedAt = NaN;
  host.capture = async budget => {
    const sample = await capture(budget);
    await clock.delay(700); // 500 ms of CPU sampling plus 200 ms for scans and host checks.
    lastCheckFinishedAt = clock.now();
    return sample;
  };
  const evidence = await waitForQuietHost(host, () => {}, { sessionRecheckCalls: () => sessionCalls(clock.now()) }, clock);
  assert.equal(evidence.quietWait.sessionWindowRealignments, 0);
  assert.equal(evidence.sessionWindow?.openAt, 6_000);
  assert.equal(evidence.sessionWindow?.closeAt, 25_750);
  assert.equal(evidence.sessionWindow!.openAt - lastCheckFinishedAt, 300);
  assert.deepEqual(evidence.before.map(sample => sample.at), [3_000, 4_000, 5_000]);
});

test('Ubuntu waits after slow host checks finish before opening the next quiet scan', async () => {
  const clock = fakeClock();
  const mac = fakeMac(clock.now, () => true);
  const host: HostStability = { name: 'Ubuntu', captureEnd: async () => assert.fail(), captureStart: () => assert.fail(),
    capturePoint: async () => assert.fail(), async capture(budget) {
    const sample = await mac.capture(budget);
    await clock.delay(925);
    return sample;
  } };
  const evidence = await waitForQuietHost(host, () => {}, {}, clock);
  assert.deepEqual(evidence.before.map(sample => sample.at), [2000, 3175, 4350]);
});

test('Ubuntu closes the end scan at the bracket boundary and retains a non-quiet reading', async () => {
  let now = 500;
  const mac = fakeMac(() => now, () => false);
  const clock = fakeClock();
  const evidenceBefore = await waitForQuietHost(fakeMac(clock.now, () => true), () => {}, {}, clock);
  beginCapture(mac, evidenceBefore);
  assert.equal(beginEndCapture(mac, 400), undefined);
  const ubuntu: HostStability = { name: 'Ubuntu', capture: async () => assert.fail(),
    capturePoint: async () => assert.fail(),
    captureStart(_budget, accepted) {
      assert.equal(accepted, evidenceBefore.before.at(-1));
    },
    captureEnd(budget, startedAt) {
      assert.equal(startedAt, 400);
      return mac.capture(budget);
    },
  };
  beginCapture(ubuntu, evidenceBefore);
  const pending = beginEndCapture(ubuntu, 400);
  now = 2000; // Log handling starts after the closing scan.
  const evidence: Pick<HostEvidence, 'after'> = {};
  const sample = await captureAfter(ubuntu, result => Object.assign(evidence, result), undefined, pending);
  assert.equal(sample.at, 500);
  assert.equal(sample.quiet, false);
  assert.equal(evidence.after, sample);
});
