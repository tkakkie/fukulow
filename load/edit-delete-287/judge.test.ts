import assert from 'node:assert/strict';
import { test } from 'node:test';
import { correctnessBlocks, judge, judgeCorrectness, judgeImpact, judgeImpactResources, judgePeak, judgeReplay, judgeSteady, judgeTraffic, judgeWrite } from './judge.ts';
import type { ImpactArm, PeakArm, Round } from './judge.ts';
import { waitEdgesMs } from './decisions.ts';
import { deliveryLatencies } from './impact.ts';
import { fixedSlots, g12, g3, g4a, g4b, operations, type Operation, type Slot } from './plan.ts';
import { expectedStatus, type RequestSample } from './traffic.ts';

const values = (n: number, value: number) => Array<number>(n).fill(value);
const around = (limit: number, step = 1) => [limit - step, limit, limit + step];
const verdicts = ['PASS', 'PASS', 'FAIL'];
const mib = 1024 ** 2;

function requests(slots: readonly Slot[], duration: (slot: Slot, index: number) => number): RequestSample[] {
  return slots.map((slot, index) => ({operation: slot.operation, scheduledMs: slot.atMs, startedMs: slot.atMs,
    completedMs: slot.atMs + duration(slot, index), status: expectedStatus(slot.operation), error: null}));
}

function arm(size: keyof typeof g12, operation: Operation, p95: number, p99: number, walBytes = 100) {
  const {rate, count, members} = g12[size];
  const slots = fixedSlots([{rate, operation, members, firstMember: 0}], 0, count / rate);
  return {requests: requests(slots, (_, i) => i < 950 ? p95 : p99), walBytes};
}

const writeCase = (size: keyof typeof g12, edit95: number, edit99: number, delete95: number, delete99: number, send95 = 400) =>
  ({send: arm(size, 'send', send95, send95), edit: arm(size, 'edit', edit95, edit99), delete: arm(size, 'delete', delete95, delete99)});

test('G1 and G2 judge the p95 and p99 of Edit and Delete independently at each boundary', () => {
  for (const [size, limits] of [['typical', [150, 300, 150, 300]], ['maximum', [500, 1000, 300, 600]]] as const) {
    limits.forEach((limit, index) => {
      const results = around(limit).map(value => {
        const args: [number, number, number, number] = [...limits];
        args[index] = value;
        return judgeWrite(writeCase(size, ...args), size).latency;
      });
      assert.deepEqual(results, verdicts, `${size} index ${index}`);
    });
  }
});

test('G2 compares each mutation p95 to the maximum-length Send p95', () => {
  assert.deepEqual(around(250).map(v => judgeWrite(writeCase('maximum', v, 500, 100, 500, 100), 'maximum').latency), verdicts);
  assert.deepEqual(around(150).map(v => judgeWrite(writeCase('maximum', 200, 500, v, 500, 100), 'maximum').latency), verdicts);
});

test('G5 compares bytes per completed operation at each size', () => {
  for (const size of ['typical', 'maximum'] as const) {
    for (const [operation, limit] of [['edit', 250], ['delete', 150]] as const) {
      assert.deepEqual(around(limit).map(walBytes => {
        const results = writeCase(size, 50, 60, 50, 60);
        results[operation].walBytes = walBytes;
        return judgeWrite(results, size).wal;
      }), verdicts);
    }
  }
});

test('rate, refusals, invalid data and omitted samples have distinct outcomes', () => {
  const slots = fixedSlots([{operation: 'edit', rate: 5, members: 20, firstMember: 0}], 0, 20);
  const check = (sample: RequestSample[] | undefined) => judgeTraffic(sample, slots, {edit: 5}).status;
  const normal = requests(slots, () => 2);
  assert.equal(check(normal), 'PASS');
  const missed = (i: number): RequestSample => ({...normal[i], startedMs: null, completedMs: null, status: null, error: null});
  assert.equal(check([missed(0), ...normal.slice(1)]), 'PASS');
  assert.equal(check([missed(0), missed(1), ...normal.slice(2)]), 'FAIL');
  assert.equal(check([{...normal[0], startedMs: 200, completedMs: 202}, missed(1), ...normal.slice(2)]), 'FAIL');
  assert.equal(check(undefined), 'NOT EVALUATED');
  assert.equal(check(normal.slice(1)), 'NOT EVALUATED');
  assert.equal(check([{...normal[0], completedMs: -1}, ...normal.slice(1)]), 'NOT EVALUATED');
  for (const status of [429, 503, 500, 409]) assert.equal(check([{...normal[0], status}, ...normal.slice(1)]), 'FAIL');
  assert.equal(check([{...normal[0], error: 'TimeoutError', status: null}, ...normal.slice(1)]), 'FAIL');
});

const cpuP99 = (p99: number) => [...values(296, 5), ...values(4, p99)];

function impactResources(): ImpactArm {
  return {deliveryMs: [...values(95, 200), ...values(5, 500)], appCpu: cpuP99(8), dbCpu: cpuP99(8),
    rss: values(300, 2048 * mib), active: [...values(285, 24), ...values(15, 32)], activePeak: 32, poolTimeouts: 0,
    oom: false, restarted: false};
}

test('G3 applies both percentiles, CPU limits, pool activity, and RSS to each arm', () => {
  const check = (change: Partial<ImpactArm>) => judgeImpactResources({...impactResources(), ...change}, 100);
  assert.deepEqual(around(200).map(v => check({deliveryMs: [...values(95, v), ...values(5, 500)]})), verdicts);
  assert.deepEqual(around(500).map(v => check({deliveryMs: [...values(95, 200), ...values(5, v)]})), verdicts);
  for (const key of ['appCpu', 'dbCpu'] as const) {
    assert.deepEqual(around(6, 0.1).map(v => check({[key]: values(300, v)})), verdicts);
    assert.deepEqual(around(8, 0.1).map(v => check({[key]: cpuP99(v)})), verdicts);
  }
  assert.deepEqual(around(2048 * mib).map(v => check({rss: values(300, v)})), verdicts);
  assert.deepEqual(around(24).map(v => check({active: [...values(285, v), ...values(15, 32)]})), verdicts);
  assert.deepEqual(around(32).map(v => check({activePeak: v})), verdicts);
  assert.deepEqual([-1, 0, 1].map(v => check({poolTimeouts: v})), ['NOT EVALUATED', 'PASS', 'FAIL']);
  assert.equal(check({appCpu: []}), 'NOT EVALUATED');
  for (const key of ['oom', 'restarted'] as const) {
    assert.equal(check({[key]: true}), 'FAIL');
    assert.equal(check({[key]: undefined}), 'NOT EVALUATED');
  }
});

function sendImpact(mixed: boolean, p95: number, p99: number): ImpactArm {
  const lanes = mixed ? [...g3.sends, ...g3.mutations] : g3.sends;
  const slots = fixedSlots(lanes, g3.warmupSeconds, g3.measuredSeconds, g3.tailSeconds);
  let sends = 0;
  const wallFrom = 1000, wallTo = wallFrom + g3.measuredSeconds * 1000;
  const poolCuts = ['general', 'send_preflight', 'send_admitted'].flatMap(pool =>
    Array.from({length: 301}, (_, i) => ({pool, at: wallFrom + i * 1000, sequence: i + 1, elapsedMs: 1000,
      wait: [...waitEdgesMs.map(edge => edge >= 10 ? i : 0), i], active: 1, peak: 2, timeouts: 0})));
  return {...impactResources(), watcherError: false, wallFrom, wallTo, poolCuts, requests: requests(slots, slot => {
    if (slot.atMs >= (g3.warmupSeconds + g3.measuredSeconds) * 1000) return 10_000;
    return slot.measured && slot.operation === 'send' && ++sends > 28500 ? p99 : p95;
  }), deliveryMs: values(495000, 100)};
}

test('G3 judges both arms and keeps tail slots out of Send latency', () => {
  const base = sendImpact(false, 100, 250);
  const mixed = sendImpact(true, 100, 250);
  for (const isMixed of [false, true]) {
    for (const [limit, lower, upper] of [[100, 100, 250], [250, 100, 250]] as const) {
      const results = around(limit).map(value => {
        const arm = sendImpact(isMixed, limit === 100 ? value : lower, limit === 250 ? value : upper);
        return judgeImpact(isMixed ? {baseline: base, mixed: arm} : {baseline: arm, mixed});
      });
      assert.deepEqual(results, verdicts, `mixed=${isMixed}, limit=${limit}`);
    }
  }
  const compare = sendImpact(false, 50, 100);
  assert.deepEqual(around(55).map(v => judgeImpact({baseline: compare, mixed: sendImpact(true, v, 100)})), verdicts);
  assert.deepEqual(around(110).map(v => judgeImpact({baseline: compare, mixed: sendImpact(true, 50, v)})), verdicts);
  assert.equal(judgeImpact({baseline: base, mixed: {...mixed, poolCuts: undefined}}), 'NOT EVALUATED');
  const tailStart = (g3.warmupSeconds + g3.measuredSeconds) * 1000;
  const withTailChange = (n: number, change: Partial<RequestSample>) => {
    let left = n;
    const samples = mixed.requests!.map(row => row.scheduledMs >= tailStart && row.operation === 'send' && left-- > 0 ?
      {...row, ...change} : row);
    return judgeImpact({baseline: base, mixed: {...mixed, requests: samples}});
  };
  const skipped = {startedMs: null, completedMs: null, status: null, error: null};
  assert.deepEqual([2, 3, 4].map(n => withTailChange(n, skipped)), verdicts);
  assert.equal(withTailChange(1, {status: 429}), 'FAIL');
  assert.equal(withTailChange(1, {status: null, error: 'TimeoutError'}), 'FAIL');
});

test('delivery samples stop at the measured window even when tail receipts arrive', () => {
  const slots = fixedSlots(g3.sends, g3.warmupSeconds, g3.measuredSeconds, g3.tailSeconds);
  const end = (g3.warmupSeconds + g3.measuredSeconds) * 1000;
  const boundary = slots.filter(slot => slot.atMs === end - 10 || slot.atMs === end);
  const accepted = boundary.map((slot, i) => ({slot: {...slot, channel: 0},
    entry: {message: {id: String(i), version: i + 1}}})) as Parameters<typeof deliveryLatencies>[1]['accepted'];
  const receipts = boundary.map((slot, i) => ({id: String(i), seq: i + 1, atMs: slot.atMs + 50, kind: 'create' as const}));
  assert.deepEqual(deliveryLatencies([{member: 349, channel: 0, receipts}],
    {requests: requests(boundary, () => 1), accepted, zero: 0}), {deliveryMs: [50], watcherError: false, editedAtMismatch: false});
});

const peakArm = (limit: number, idle = 0): PeakArm => ({totalMs: 200, anonBytes: [limit - 1, limit], idleAnon: idle,
  errorCount: 0, oom: false, restarted: false, latencyMs: values(g4a.count, 1)});

test('G4a enforces all deltas with the same constants for both body shapes', () => {
  const run = (send: PeakArm, edit: PeakArm, del: PeakArm) => judgePeak({send, edit, delete: del});
  assert.deepEqual(around(192 * mib).map(v => run(peakArm(180 * mib), peakArm(v), peakArm(10))), verdicts);
  assert.deepEqual(around(112 * mib).map(v => run(peakArm(100), peakArm(100), peakArm(v))), verdicts);
  assert.deepEqual(around(180 * mib).map(v => run(peakArm(100 * mib), peakArm(v), peakArm(10))), verdicts);
  assert.equal(run(peakArm(100), {...peakArm(100), oom: true}, peakArm(10)), 'FAIL');
  assert.equal(run(peakArm(100), peakArm(100), {...peakArm(10), restarted: true}), 'FAIL');
  for (const anonBytes of [undefined, [], [100]])
    assert.equal(run(peakArm(100), {...peakArm(100), anonBytes}, peakArm(10)), 'NOT EVALUATED');
});

test('G4b judges the last versus first five minutes and the absolute cap', () => {
  const slots = fixedSlots(g4b.lanes, g4b.warmupSeconds, g4b.measuredSeconds);
  const normal = {requests: requests(slots, () => 2), oom: false, restarted: false};
  assert.deepEqual(around(1050).map(v => judgeSteady({...normal, rss: [...values(300, 1000), ...values(300, 1100), ...values(300, v)]})), verdicts);
  assert.deepEqual(around(2048 * mib).map(v => judgeSteady({...normal, rss: values(900, v)})), verdicts);
  assert.equal(judgeSteady(normal), 'NOT EVALUATED');
  assert.equal(judgeSteady({...normal, rss: values(899, 1000)}), 'NOT EVALUATED');
  assert.equal(judgeSteady({...normal, rss: values(900, 1000), restarted: true}), 'FAIL');
});

test('G6 requires exact counts and judges the replay ratio', () => {
  const evidence = (counts: Record<Operation, number>, ms: number) =>
    ({counts, latencyMs: values(1000, ms), errors: 0, positioned: 1000});
  const baseline = evidence({send: 1000, edit: 0, delete: 0}, 100);
  const counts = {send: 667, edit: 238, delete: 95};
  assert.deepEqual(around(110).map(ms => judgeReplay({'send-only': baseline, mixed: evidence(counts, ms)})), verdicts);
  for (const adjustment of [-1, 1]) for (const operation of ['edit', 'delete'] as const) {
    assert.equal(judgeReplay({'send-only': baseline, mixed: evidence({...counts, send: counts.send - adjustment,
      [operation]: counts[operation] + adjustment}, 100)}), 'NOT EVALUATED');
  }
});

test('G7 requires a passing check after every arm', () => {
  assert.equal(judgeCorrectness(undefined), 'NOT EVALUATED');
  const passed = {loggedOnce: true, stateMatches: true, searchConsistent: true, dbStateMatches: true,
    responseEditedAtMismatch: false, editedAtMismatch: false};
  const checks = Object.fromEntries(correctnessBlocks.map(block => [block, passed]));
  assert.equal(judgeCorrectness(checks), 'PASS');
  for (const block of correctnessBlocks) {
    assert.equal(judgeCorrectness({...checks, [block]: undefined}), 'NOT EVALUATED');
    for (const key of Object.keys(passed) as (keyof typeof passed)[]) {
      assert.equal(judgeCorrectness({...checks, [block]: {...passed, [key]: !passed[key]}}), 'FAIL');
    }
  }
});

test('one bad round out of five fails and smoke cannot be judged', () => {
  const rows: Round[] = Array.from({length: 5}, (_, i) => ({round: i + 1,
    typical: writeCase('typical', i === 3 ? 151 : 150, 300, 150, 300)}));
  const formal = judge('formal', rows);
  assert.equal(formal.status, 'FAIL');
  assert.deepEqual(formal.rounds.map(row => row.gates.G1), ['PASS', 'PASS', 'PASS', 'FAIL', 'PASS']);
  assert.equal(judge('smoke', rows).status, 'NOT EVALUATED');
  assert.equal(judge('formal', rows.slice(0, 3)).status, 'NOT EVALUATED');
  assert.equal(judge('formal', [...rows.slice(0, 3), rows[3], rows[3]]).rounds[3].gates.G1, 'NOT EVALUATED');
});
