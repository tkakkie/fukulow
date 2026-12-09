import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventLoopDelay } from './event-loop-delay.ts';

test('the event-loop artifact has timed histograms, dense tail probes and the pending cutoff probe', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'churn-event-loop-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  let now = 42;
  const monitor = eventLoopDelay(now, 6, () => now);
  now = 1042;
  t.mock.timers.tick(1000);
  now = 1067;
  t.mock.timers.tick(20);
  monitor.stop(1070);
  monitor.stop(9000);
  await monitor.save(dir, 'w2');
  const artifact = JSON.parse(await readFile(join(dir, 'w2-event-loop-delay.json'), 'utf8'));
  assert.deepEqual([artifact.startedMonoMs, artifact.stoppedMs, artifact.cutoffMs, artifact.resolutionMs,
    artifact.histogramIntervalMs, artifact.probeIntervalMs, artifact.pendingProbeMs], [42, 1028, 6000, 10, 1000, 20, 1040]);
  assert.deepEqual(artifact.histograms.map(({fromMs, toMs}: {fromMs: number; toMs: number}) => [fromMs, toMs]),
    [[0, 1000], [1000, 1028]]);
  for (const row of artifact.histograms) {
    assert.ok(Number.isInteger(row.count) && row.count >= 0);
    if (row.count) assert.ok(row.delayNs.percentiles.length > 0);
    else assert.equal(row.delayNs, null);
  }
  assert.deepEqual(artifact.probes, [{dueMs: 1000, firedMs: 1000, driftMs: 0}, {dueMs: 1020, firedMs: 1025, driftMs: 5}]);
});
