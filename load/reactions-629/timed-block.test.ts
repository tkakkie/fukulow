import assert from 'node:assert/strict';
import test from 'node:test';
import { config, type Arm, type Surface } from './config.ts';
import type { HostSample, HostStability } from './host-profile.ts';
import type { PageRead } from './http-replay.ts';
import { judgeLatency } from './latency.ts';
import { waitForQuietHost, type HostEvidence } from './quiet-wait.ts';
import { runReplaySuite } from './replay-runner.ts';
import { replayPoints, replayUnitCount } from './replay-schedule.ts';
import { timedBlock } from './timed-block.ts';

const { readers, blockOrder, timedRequestsPerBlock: count, discardedWarmupsPerReaderPerBlock: warmups } = config.replay;
const perLane = count / readers;

function fixture(arm: Arm, { hostName = 'Ubuntu', surface = 'websocket', crossHalf = 0, missNext = false,
  noNextTick = false, shortHalf = false, abortBetween = false, pooledCpuOverLimit = false, hostFailureHalf = 0 }: {
  hostName?: 'Ubuntu' | 'Mac'; surface?: Surface; crossHalf?: number; missNext?: boolean;
  noNextTick?: boolean; shortHalf?: boolean; abortBetween?: boolean; pooledCpuOverLimit?: boolean; hostFailureHalf?: number;
} = {}) {
  let now = 0;
  const clock = { now: () => now, delay: async (ms: number) => { now += ms; } };
  const records = new Map<string, unknown>();
  const hosts = new Map<number | undefined, HostEvidence>();
  const trafficCalls: number[][] = [];
  const controller = new AbortController();
  let sessions = 0, half = 0, scanStart = 0, statementsJudged = 0;
  const sample = (quiet = true): HostSample => ({ at: now, quiet, load: [0, 0, 0], hostCpus: 16, loadPerCpu: 0,
    thermal: null, dockerInfo: {}, dockerPinned: true, foreignContainers: [], missingContainers: [],
    maxForeignProcessCpu: 0, totalForeignCpu: 0, busiestForeignProcesses: [], hostProblems: [] });
  const host: HostStability = hostName === 'Mac' ? { name: 'Mac', capture: async () => sample() } : {
    name: 'Ubuntu',
    capturePoint: async () => ({ valid: true }),
    capture: async () => sample(!missNext || now < 33_000 || now >= 38_000),
    captureStart: () => { scanStart = now; },
    async captureEnd(_budget, _startedAt, split) {
      if (!split) return sample();
      // By default the first half uses 30% CPU and the second uses 0%, pooling to 15%.
      const dockerPinned = half !== hostFailureHalf;
      const firstHalfTicks = pooledCpuOverLimit ? 540 : 270;
      return { ...sample(dockerPinned && half !== 1), dockerPinned,
        splitCpu: { intervalMs: now - scanStart, clockTicksPerSecond: 100,
          foreign: [{ pid: 10, start: 1, command: 'worker', ticks: half === 1 ? firstHalfTicks : 0 }], kernel: [] } };
    },
  };
  const snapshot = (scan?: () => void) => {
    scan?.();
    return { instance: 'fixture', dbid: 1, atMs: now, activeMaintenance: [],
      snapshot: { entries: [], statementsReset: null, databaseReset: null, dealloc: 0, maintenanceResets: {} } };
  };
  const statements = { status: 'PASS', pages: count, statementCalls: count, targetBuffers: 2 * count,
    statementsPerPage: 1, buffersPerPage: 2, background: {} } as const;
  const preflight: Parameters<typeof timedBlock>[3] = {
    assertLoggingOff() {},
    sessionRecheckCalls: async () => noNextTick && now >= 31_000 ? 2 : 1 + Math.floor((now + 29_000) / 30_000),
    before: (_surface, _resets, scan) => snapshot(scan),
    after: (_resets, scan) => {
      // The traffic fits, but its closing SQL read reaches the exclusive boundary.
      if (half === crossHalf) now = hosts.get(half)!.sessionWindow!.closeAt;
      return snapshot(scan);
    },
    judge: (_surface, pages) => { assert.equal(pages, count); statementsJudged++; return statements; },
    judgeIntervals: (_surface, pages, intervals) => {
      assert.equal(pages, count);
      assert.equal(intervals.length, 2);
      assert.ok(intervals[0].after.atMs! < intervals[1].before.atMs!);
      statementsJudged++;
      return statements;
    },
  };
  const page = (lane: number, ordinal: number): PageRead => ({
    ms: lane * 1000 + ordinal, positions: [],
    outcome: surface === 'websocket'
      ? { surface, transportError: false, afterSeq: 0, positions: [], caughtUpSeq: 0, expectedDepth: 0 }
      : { surface: 'rest-50', status: 200, transportError: false, afterSeq: 0, positions: [], requested: 1, throughSeq: 0 },
  });
  const deps: NonNullable<Parameters<typeof timedBlock>[8]> = {
    ...clock, waitForQuietHost: (host, save, options) => waitForQuietHost(host, save, options, clock),
    authorizedExplain: () => ({} as ReturnType<NonNullable<Parameters<typeof timedBlock>[8]>['authorizedExplain']>),
    async containerLogs() {
      if (abortBetween && half === 1) controller.abort();
      // A checkpoint overlaps the gap, outside both replay brackets.
      return half === 2 ? '1970-01-01 00:00:20.000 UTC [1] LOG:  checkpoint starting: time\n' +
        '1970-01-01 00:00:21.000 UTC [1] LOG:  checkpoint complete: done'
        : '1970-01-01 00:00:00.000 UTC [1] LOG:  database system is ready';
    },
    async withReplayTraffic(_stack, _arm, _fixture, _unit, cohort, run) {
      assert.equal(cohort, 3);
      sessions++;
      return run(async (size, offset, timed) => {
        trafficCalls.push([size, offset, Number(timed)]);
        if (timed) { half++; now += 9000; }
        const pages = Array.from({ length: readers }, (_, lane) =>
          Array.from({ length: size }, (_, i) => page(lane, offset + i))).flat();
        return shortHalf && half === 2 ? pages.slice(1) : pages;
      });
    },
  };
  const save = (name: string, value: unknown) => records.set(name, value);
  const unit: Parameters<typeof timedBlock>[1] = { surface, label: '100k', page: () => ({
    surface, channel: { name: '100k', id: 'fixture', base: 0, tail: 0 }, limit: 50, depth: 0, afterSeq: 0,
  }) };
  const run = () => timedBlock({ arm, stack: { db: 'fixture' } } as Parameters<typeof timedBlock>[0], unit, 3, preflight, host, save,
    (value, half) => hosts.set(half, value), controller.signal, deps);
  const runSuite = () => runReplaySuite(async () => {
    await run();
    assert.fail('Replay continued after split block failure');
  }, save, () => assert.fail('Host is already supplied'));
  return { run, runSuite, trafficCalls, records, hosts, trafficSessions: () => sessions, statementsJudged: () => statementsJudged };
}

test('Ubuntu splits both WebSocket arms identically and keeps the old block result and sample order', async () => {
  const unsplit = fixture('B', { hostName: 'Mac' });
  const expected = await unsplit.run();
  assert.deepEqual(unsplit.trafficCalls, [[warmups, 0, 0], [perLane, warmups, 1]]);
  assert.equal(unsplit.hosts.size, 1);
  for (const arm of ['A', 'B'] as const) {
    const split = fixture(arm);
    const result = await split.run();
    assert.deepEqual(result, expected);
    const splitBlocks = blockOrder.map(() => Array.from(result.sampleSummary.ms));
    const unsplitBlocks = blockOrder.map(() => Array.from(expected.sampleSummary.ms));
    assert.deepEqual(judgeLatency(splitBlocks, unsplitBlocks), judgeLatency(unsplitBlocks, unsplitBlocks));
    assert.equal(split.trafficSessions(), 1);
    assert.equal(split.statementsJudged(), 1);
    assert.deepEqual(split.trafficCalls, [[warmups, 0, 0], [perLane / 2, warmups, 1], [perLane / 2, warmups + perLane / 2, 1]]);
    assert.deepEqual(split.records.get('samples'), unsplit.records.get('samples'));
    assert.equal(split.hosts.get(2)?.sessionWindow?.openAt, 36_000);
    assert.equal((split.records.get('bracket') as { timedMs: number }).timedMs, 18_000);
    assert.equal((split.records.get('cpu') as { maxForeignProcessCpu: number }).maxForeignProcessCpu, 15);
  }
  for (const arm of ['A', 'B'] as const) {
    const rest = fixture(arm, { surface: 'rest-50' });
    await rest.run();
    assert.deepEqual(rest.trafficCalls, unsplit.trafficCalls);
  }
  assert.equal(replayPoints.reduce((total, { cell }) => total + replayUnitCount(cell), 0) * blockOrder.flat().length, 576);
  assert.equal(576 * count, 921_600);
});

for (const half of [1, 2]) {
  test(`crossing the window at half ${half} stops the suite as INVALID without a logical block`, async () => {
    const split = fixture('B', { crossHalf: half });
    await assert.rejects(split.runSuite(), /crossed its Session recheck window/);
    assert.equal(split.trafficCalls.length, 1 + half);
    assert.equal(split.hosts.get(half)?.sessionWindowOverrun, true);
    assert.equal((split.records.get('results') as { status: string }).status, 'INVALID');
    assert.equal(split.records.has('samples'), false);
    assert.equal(split.statementsJudged(), 0);
  });
}

for (const [cause, options, halves, pooledCpuQuiet] of [
  ['pooled CPU exceeds the limit', { pooledCpuOverLimit: true }, 2, false],
  ['host conditions fail at the first half close', { hostFailureHalf: 1 }, 1, undefined],
  ['host conditions fail at the second half close', { hostFailureHalf: 2 }, 2, undefined],
] as const) {
  test(`split WebSocket replay stops as INVALID when ${cause}`, async () => {
    const split = fixture('B', options);
    await assert.rejects(split.runSuite(), { message: 'Ubuntu was outside preregistered limits at block end' });
    assert.deepEqual(split.trafficCalls, [
      [warmups, 0, 0], [perLane / 2, warmups, 1], [perLane / 2, warmups + perLane / 2, 1],
    ].slice(0, 1 + halves));
    assert.equal(split.hosts.size, halves);
    assert.equal((split.records.get('cpu') as { quiet: boolean } | undefined)?.quiet, pooledCpuQuiet);
    assert.equal(split.records.has('samples'), false);
    assert.equal(split.records.has('bracket'), false);
    assert.equal(split.statementsJudged(), 0);
    const result = split.records.get('results') as { status: string; completed: unknown[] };
    assert.equal(result.status, 'INVALID');
    assert.deepEqual(result.completed, []);
  });
}

test('missing the next opening realigns within the existing wait and runs only the second half', async () => {
  const split = fixture('B', { missNext: true });
  await split.run();
  assert.equal(split.hosts.get(2)?.sessionWindow?.openAt, 66_000);
  assert.equal(split.hosts.get(2)?.quietWait.sessionWindowRealignments, 1);
  assert.equal(split.trafficCalls.length, 3);
  assert.equal(split.trafficSessions(), 1);
});

for (const [options, reason, calls] of [
  [{ noNextTick: true }, /Did not observe/, 2],
  [{ shortHalf: true }, /Incomplete timed WebSocket half/, 3],
  [{ abortBetween: true }, /abort/i, 2],
] as const) {
  test(`discards the logical block on ${Object.keys(options)[0]}`, async () => {
    const split = fixture('A', options);
    await assert.rejects(split.runSuite(), reason);
    assert.equal(split.trafficCalls.length, calls);
    assert.equal(split.records.has('bracket'), false);
    assert.equal(split.records.has('samples'), false);
    assert.equal(split.statementsJudged(), 0);
    assert.equal((split.records.get('results') as { status: string }).status, 'INVALID');
  });
}
