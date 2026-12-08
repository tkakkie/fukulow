import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judge, judgeCorrectness, judgeImpact, judgeImpactResources, judgePeak, judgeSteady, judgeTraffic, judgeWrite } from './judge.ts';
import type { ImpactArm, PeakArm, Round } from './judge.ts';
import { fixedSlots, g12, g3, g4a, g4b, operations, type Operation, type Slot } from './plan.ts';
import { expectedStatus, type RequestSample } from './traffic.ts';

const values = (n: number, value: number) => Array<number>(n).fill(value);
const around = (limit: number, step = 1) => [limit - step, limit, limit + step];
const verdicts = ['PASS', 'PASS', 'FAIL'];
const blockedVerdicts = ['NOT EVALUATED', 'NOT EVALUATED', 'FAIL'];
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
  const slots = fixedSlots(lanes, g3.warmupSeconds, g3.measuredSeconds);
  let sends = 0;
  return {...impactResources(), requests: requests(slots, slot =>
    slot.measured && slot.operation === 'send' && ++sends > 28500 ? p99 : p95), deliveryMs: values(495000, 100)};
}

test('G3 known Send limits fail even while full pool evidence is unavailable', () => {
  const base = sendImpact(false, 100, 250);
  for (const isMixed of [false, true]) {
    for (const [limit, lower, upper] of [[100, 100, 250], [250, 100, 250]] as const) {
      const results = around(limit).map(value => {
        const arm = sendImpact(isMixed, limit === 100 ? value : lower, limit === 250 ? value : upper);
        return judgeImpact(isMixed ? {baseline: base, mixed: arm} : {baseline: arm, mixed: base});
      });
      assert.deepEqual(results, blockedVerdicts);
    }
  }
  const compare = sendImpact(false, 50, 100);
  assert.deepEqual(around(55).map(v => judgeImpact({baseline: compare, mixed: sendImpact(true, v, 100)})), blockedVerdicts);
  assert.deepEqual(around(110).map(v => judgeImpact({baseline: compare, mixed: sendImpact(true, 50, v)})), blockedVerdicts);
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

test('G6 stays unevaluated and G7 fails any mismatch before the next restore', () => {
  assert.equal(judge('rehearsal', [{round: 1}]).rounds[0].gates.G6, 'NOT EVALUATED');
  assert.equal(judgeCorrectness(undefined), 'NOT EVALUATED');
  for (const key of ['loggedOnce', 'stateMatches', 'searchConsistent'] as const) {
    assert.equal(judgeCorrectness({G2: {loggedOnce: true, stateMatches: true, searchConsistent: true, [key]: false}}), 'FAIL');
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
