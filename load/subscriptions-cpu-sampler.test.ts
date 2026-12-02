import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hrtime } from 'node:process';
import { test, type TestContext } from 'node:test';
import workerThreads from 'node:worker_threads';
import { burstCpuEvidence, intervalMs } from './subscriptions-burst-cpu.ts';
import { sampleCpuFiles, startBurstCpuSampler } from './subscriptions-cpu-sampler.ts';

function counterFiles(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'subscriptions-cpu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { app: join(dir, 'app'), db: join(dir, 'db'), generator: join(dir, 'generator') };
}

test('sampleCpuFiles reads each role and returns timing and sampler CPU data', async t => {
  const files = counterFiles(t);
  writeFileSync(files.app, 'usage_usec 300\nuser_usec 200\nsystem_usec 100\n');
  writeFileSync(files.db, 'usage_usec 40\n');
  writeFileSync(files.generator, 'usage_usec 0\n');
  const epochMs = 1_796_127_292_000;
  t.mock.method(Date, 'now', () => epochMs);

  const capture = await sampleCpuFiles(files, () => -Infinity);
  assert.equal(capture.samples.length, 1);
  const [sample] = capture.samples;
  assert.deepEqual(sample.usageUsec, { app: 300, db: 40, generator: 0 });
  assert.equal(sample.epochMs, epochMs);
  assert.ok(Number.isFinite(sample.monotonicMs));
  assert.ok(sample.readSpanMs >= 0);
  assert.ok(capture.sampler);
  assert.ok(capture.sampler.elapsedMs >= sample.readSpanMs);
  assert.ok(capture.sampler.threadCpuUsec.user >= 0);
  assert.ok(capture.sampler.threadCpuUsec.system >= 0);
  assert.equal(capture.sourceIssue, undefined);
});

test('sampleCpuFiles keeps reading when counter data or a file is missing', async t => {
  const files = counterFiles(t);
  writeFileSync(files.app, 'user_usec 200\n');
  writeFileSync(files.generator, 'usage_usec 50\n');

  const { samples } = await sampleCpuFiles(files, () => -Infinity);
  assert.deepEqual(samples.map(sample => sample.usageUsec), [{ app: null, db: null, generator: 50 }]);
});

test('the stop deadline covers a forward wall-clock shift at the alignment limit', t => {
  const epochMs = 1_796_127_292_000;
  const settledMonotonicMs = 285;
  const wallShiftMs = 8;
  const deadlines: number[] = [];
  t.mock.property(process, 'platform', 'linux');
  t.mock.method(hrtime, 'bigint', () => BigInt(settledMonotonicMs) * 1_000_000n);
  const worker = t.mock.method(workerThreads, 'Worker', function () {
    return {
      once() {},
      postMessage(deadline: number) { deadlines.push(deadline); },
    };
  });
  syncBuiltinESMExports();
  t.after(() => {
    worker.mock.restore();
    syncBuiltinESMExports();
  });

  startBurstCpuSampler({ app: 'app', db: 'db', generator: 'generator' }).stop();
  assert.equal(deadlines.length, 1);

  const lastTick = Math.ceil(deadlines[0] / intervalMs);
  const samples = Array.from({ length: lastTick + 1 }, (_, i) => {
    const monotonicMs = i * intervalMs;
    return { monotonicMs, epochMs: epochMs + monotonicMs + (monotonicMs >= settledMonotonicMs ? wallShiftMs : 0),
      readSpanMs: 0, usageUsec: { app: i, db: i, generator: i } };
  });
  const report = burstCpuEvidence(samples, { firstSendAt: epochMs + 25,
    settledAt: epochMs + settledMonotonicMs + wallShiftMs });
  assert.equal(report.alignment?.uncertaintyMs, 10);
  assert.deepEqual(report.issues, []);
});
