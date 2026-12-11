import assert from 'node:assert/strict';
import test from 'node:test';
import { timedResult } from './c-collect.ts';
import { cMatrix, historicalPairs, pointId, useSnapshot, type CPoint } from './c-fixture.ts';
import { compareOracles, cOrder, floors, holdGate, planGate, proportional, requireOracles, scorePoint, type CPair, type TrialMetrics } from './c-gates.ts';
import { gcVisits } from './c-gc.ts';
import { cReadCells } from './c-reads.ts';
import { lifecycleRoleKeys } from './c-lifecycle.ts';
import { lookSchedule } from './paired-rules.ts';
import { timedRoleKeys } from './runtime-role.ts';
import { nextLook, type CResults } from './c-extension.ts';
import { emptyReview } from './c-match-review.ts';

const look = lookSchedule[0];
const largest = cMatrix(false).find(p => p.lifecycle && p.stratum === 'original')!;
const repeated = (candidate: number): [number, number][] => Array.from({ length: 5 }, () => [100, candidate]);
const uncertain: [number, number][] = [[100, 1], [100, 1], [100, 200], [100, 200], [100, 200]];

test('every write reduction uses an inclusive paired threshold and arm median floor', () => {
  for (const percent of [0, 30, 50, 75, 80, 85, 90, 95]) {
    const threshold = 100 - percent;
    assert.equal(proportional(repeated(threshold), look.alpha, percent / 100).gate.verdict, 'pass');
    assert.equal(proportional(repeated(threshold + 1), look.alpha, percent / 100).gate.verdict, 'fail');
    assert.equal(proportional(uncertain, look.alpha, percent / 100).gate.verdict, 'inconclusive');
  }
  const misleading = [...Array.from({ length: 10 }, (): [number, number] => [1, 0]),
    ...Array.from({ length: 10 }, (): [number, number] => [100, 69]),
    ...Array.from({ length: 5 }, (): [number, number] => [2, 40])];
  const result = proportional(misleading, lookSchedule[2].alpha, 0.30);
  assert.ok(result.thresholdBounds!.upper < 0);
  assert.equal(result.gate.verdict, 'inconclusive');
  assert.equal(proportional(Array(5).fill([0, 0]), look.alpha, 0.80).gate.verdict, 'inconclusive');
  assert.equal(proportional(repeated(0).slice(1), look.alpha, 0.80).gate.verdict, 'inconclusive');
});

test('#135 hold requires opposite endpoints for passing and failing', () => {
  assert.equal(holdGate(repeated(90), repeated(100), look.alpha).gate.verdict, 'pass');
  assert.equal(holdGate(repeated(101), repeated(110), look.alpha).gate.verdict, 'fail');
  assert.equal(holdGate(repeated(90), repeated(110), look.alpha).gate.verdict, 'inconclusive');
});

test('matrix preserves 24 original points and applies the adoption floors only to their pinned strata', () => {
  const matrix = cMatrix(false);
  assert.equal(matrix.length, 28);
  assert.equal(matrix.filter(p => p.stratum === 'original').length, 24);
  const floor = (t: number, m: number) => floors(matrix.find(p => p.operation === 'public'
    && p.stratum === 'original' && p.topics === t && p.members === m)!);
  assert.deepEqual([floor(10, 100).rows, floor(10, 1000).wal], [0.85, 0.50]);
  assert.deepEqual([floor(1000, 100).rows, floor(1000, 1000).wal, floor(10000, 100).wal], [0.95, 0.75, 0.75]);
  assert.deepEqual(floor(10000, 1000), { latency: 0.30, rows: 0.95, wal: 0.80, lifecycleRows: 0.90, lifecycleWal: 0.80 });
  assert.deepEqual(floors(matrix.find(p => p.stratum === 'at-cutoff')!),
    { latency: 0, rows: 0.90, wal: null, lifecycleRows: null, lifecycleWal: 0.80 });
  assert.deepEqual(floors(matrix.find(p => p.stratum === 'over-cutoff')!),
    { latency: 0, rows: null, wal: null, lifecycleRows: null, lifecycleWal: null });
});

const runtime = { user: 'fukulow_app', bypass: false, super: false, owns: 0, trackFunctions: 'none' };

function pointPairs(point: CPoint, repetitions = 21): CPair[] {
  const trial = (enabled: boolean): TrialMetrics => {
    const shared = useSnapshot(point, enabled);
    const members = point.members;
    const state = { fixture: Number(enabled), other: 0 };
    const route = { expected: shared ? 'snapshot' : 'eager', pointers: shared ? members : 0, headers: Number(shared),
      totals: shared ? point.topics : 0, own: shared ? historicalPairs(point) : 0, admitted: members,
      explicit: shared ? 0 : members * point.topics, density: historicalPairs(point) };
    const writerWal = { bytes: enabled ? 10 : 100, fpi: 0, records: 1 };
    return { state, baselineState: state, multiSwitches: [state, state], route, writerWal,
      roles: Object.fromEntries(timedRoleKeys.map(key => [key, runtime])),
      accessRows: enabled ? 1 : 100, holdMs: enabled ? { lower: 1, upper: 2 } : { lower: 3, upper: 4 },
      latencyMs: enabled ? 10 : 100, senderMs: enabled ? 10 : 100, senderBaselineMs: 1, multiWriterWal: writerWal.bytes,
      multiChannelSenders: Array.from({ length: 10 }, (_, i) => ({ id: String(i), fixtureIndex: i + 1,
        acquisitionIndex: i === 0 ? 1 : null, latencyMs: enabled ? 10 : 100, baselineMs: 1,
        addedWaitMs: enabled ? 9 : 99, observedWait: i === 0 })),
      reads: cReadCells(point).map(cell => ({ cell, sampleMs: Array(repetitions).fill(enabled ? 1 : 2), flags: [] })),
      lifecycle: point.lifecycle ? { state, route, roles: Object.fromEntries(lifecycleRoleKeys.map(key => [key, runtime])) as
        NonNullable<TrialMetrics['lifecycle']>['roles'], issues: [], markMs: enabled ? 1 : 2, markWal: enabled ? 1 : 2,
        probes: Array.from({ length: Math.min(2, gcVisits(point.topics, historicalPairs(point))) },
          () => ({ reader: enabled ? 1 : 2, sender: enabled ? 1 : 2, marker: enabled ? 1 : 2, concurrent: true, flags: [] })),
        totals: { rows: enabled ? 1 : 100, writerWal, clusterWalBytes: 100 } } : undefined };
  };
  return Array.from({ length: repetitions === 21 ? 5 : 2 }, (_, repeat) =>
    ({ repeat, order: cOrder(0, repeat), eager: trial(false), c: trial(true), differences: [], review: emptyReview() }));
}

test('full scoring gates access, marks, GC, hold, WAL and both sender groups independently', () => {
  const good = pointPairs(largest);
  const score = scorePoint(largest, 0, good, look, 21);
  assert.equal(score.verdict, 'pass');
  const change: Record<string, (t: TrialMetrics) => void> = {
    'access-latency': t => { t.latencyMs = 150; },
    'sender-added-wait': t => { t.senderMs = 150; },
    'access-writer-wal': t => { t.writerWal.bytes = 150; },
    'multi-channel-writer-wal': t => { t.multiWriterWal = 150; },
    '#135-hold': t => { t.holdMs = { lower: 5, upper: 5 }; },
    'multi-channel-affected': t => { t.multiChannelSenders[0].addedWaitMs = 150; },
    'multi-channel-controls': t => { t.multiChannelSenders[1].addedWaitMs = 150; },
    'access-row-floor': t => { t.accessRows = 8; },
    'access-wal-floor': t => { t.writerWal.bytes = 25; },
    'lifecycle-mark-latency': t => { t.lifecycle!.markMs = 5; },
    'lifecycle-mark-wal': t => { t.lifecycle!.markWal = 5; },
    'lifecycle-wal': t => { t.lifecycle!.totals.writerWal.bytes = 30; },
    'lifecycle-rows': t => { t.lifecycle!.totals.rows = 20; },
    'gc-overlap-sender': t => { t.lifecycle!.probes[0].sender = 5; },
    'gc-overlap-marker': t => { t.lifecycle!.probes[0].marker = 5; },
  };
  assert.deepEqual(Object.keys(change).sort(), Object.keys(score.writes).sort());
  for (const [key, alter] of Object.entries(change)) {
    const mixed = pointPairs(largest);
    alter(mixed[0].c);
    const uncertain = scorePoint(largest, 0, mixed, look, 21);
    assert.equal(uncertain.writes[key].gate.verdict, 'inconclusive', key);
    assert.equal(uncertain.extendable, true, key);
    mixed.slice(1).forEach(p => alter(p.c));
    const rejected = scorePoint(largest, 0, mixed, look, 21);
    assert.equal(rejected.writes[key].gate.verdict, 'fail', key);
    assert.equal(rejected.verdict, 'fail', key);
    assert.equal(rejected.extendable, false, key);
  }
});

test('median and p95 are separate read gates, with slowdown taking precedence over allowance', () => {
  const pairs = pointPairs(largest);
  pairs.forEach(p => { p.c.reads[0].sampleMs.fill(2.01, 19); });
  let read = scorePoint(largest, 0, pairs, look, 21).reads[0];
  assert.equal(read.median.gate.verdict, 'pass');
  assert.equal(read.p95.gate.verdict, 'fail');
  pairs[0].c.reads[0].sampleMs.fill(2.20);
  pairs[1].c.reads[0].sampleMs.fill(1);
  read = scorePoint(largest, 0, pairs, look, 21).reads[0];
  assert.equal(read.median.gate.verdict, 'inconclusive');
  assert.equal(read.p95.gate.verdict, 'inconclusive');
});

test('GC reader regressions, oracle mismatch and backlog failure reject; temp I/O withholds', () => {
  const pairs = pointPairs(largest);
  assert.equal(scorePoint(largest, 0, pairs, look, 21).gcReader!.gate.verdict, 'pass');
  pairs[0].c.lifecycle!.probes[0].reader = 4;
  assert.equal(scorePoint(largest, 0, pairs, look, 21).gcReader!.gate.verdict, 'inconclusive');
  pairs.forEach(p => { p.c.lifecycle!.probes[0].reader = 4; });
  assert.equal(scorePoint(largest, 0, pairs, look, 21).gcReader!.gate.verdict, 'fail');
  pairs[0].c.lifecycle!.probes[0].concurrent = false;
  assert.equal(scorePoint(largest, 0, pairs, look, 21).gcReader!.gate.verdict, 'inconclusive');
  pairs[0].c.lifecycle!.issues.push('GC did not reach quiescence');
  assert.equal(scorePoint(largest, 0, pairs, look, 21).lifecycle!.gc.verdict, 'fail');
  pairs[0].differences.push('baseline/topic-positions');
  assert.equal(scorePoint(largest, 0, pairs, look, 21).correctness.verdict, 'fail');
  assert.equal(planGate([]).verdict, 'pass');
  assert.equal(planGate([{ kind: 'temp-io', node: 'execution', detail: '1 block' }]).verdict, 'inconclusive');
  assert.equal(planGate([{ kind: 'count-messages', node: 'count', detail: 'messages' }]).verdict, 'fail');
});

test('oracle comparison requires every section even when both arms omit it', () => {
  for (const point of cMatrix(true, true)) {
    const cases = ['parents', 'topic-positions', 'counts', 'projection'];
    const stages = ['baseline', 'sparse'];
    if (point.stratum === 'near-all-marked') {
      stages.push('near-all');
      cases.push('old-W/older', 'old-W/newer');
    } else if (point.stratum !== 'original') {
      cases.push('returning/old-W/older', 'returning/old-W/newer');
    }
    if (point.stratum === 'mixed') cases.push('returning/counts', 'returning/projection', 'legacy/counts', 'legacy/projection');
    if (point.stratum !== 'original') {
      cases.push('returning/fixed-W/page');
      if (point.stratum === 'mixed') cases.push('legacy/fixed-W/page');
      cases.push(...cases.filter(c => c.endsWith('projection') || c.includes('old-W') || c.endsWith('/page')).map(c => `${c}/bounded`));
    }
    const sections = stages.flatMap(stage => cases.map(section => `${stage}/${section}`));
    if (point.lifecycle) sections.push('lifecycle');
    const oracle = Object.fromEntries(sections.map(section => [section, [1, 2, 3]]));
    assert.deepEqual(compareOracles(point, oracle, structuredClone(oracle)), []);
    assert.deepEqual(compareOracles(point, {}, {}).sort(), sections.sort());
    for (const section of sections) {
      const incomplete = { ...oracle };
      delete incomplete[section];
      assert.deepEqual(compareOracles(point, incomplete, incomplete), [section]);
      assert.deepEqual(compareOracles(point, oracle, incomplete), [section]);
      assert.deepEqual(compareOracles(point, oracle, { ...oracle, [section]: [1, 2, 4] }), [section]);
    }
    const pairs = pointPairs(point, 3);
    pairs[0].differences = compareOracles(point, {}, {});
    assert.equal(scorePoint(point, 0, pairs, null, 3).correctness.verdict, 'fail');
  }
});

test('scoring refuses missing or malformed serialized oracle differences', () => {
  const [pair, ...rest] = pointPairs(largest);
  const { differences: _differences, ...incomplete } = pair;
  for (const evidence of [incomplete, ...[null, {}, '', [0], [' '], Array(1)].map(differences => ({ ...pair, differences }))]) {
    assert.throws(() => scorePoint(largest, 0, [evidence as CPair, ...rest], look, 21), /oracle differences evidence/);
  }
});

test('missing evidence refuses scoring and unresolved review withholds extension even when statistics pass', () => {
  const pairs = pointPairs(largest);
  assert.throws(() => requireOracles(largest, {}), /missing oracle evidence/);
  for (const category of ['temp', 'warnings', 'missingProof'] as const) {
    const sample = structuredClone(pairs);
    sample[0].review[category].push('synthetic outstanding review');
    const score = scorePoint(largest, 0, sample, look, 21);
    assert.match(score.evidence.reason, /synthetic outstanding review/);
    assert.equal(score.verdict, 'inconclusive');
    assert.equal(score.extendable, false);
  }
  const structural = structuredClone(pairs);
  for (const arm of ['eager', 'c'] as const) structural[0][arm].reads[0].flags.push({
    node: 'scan', kind: 'broad-rescan', detail: 'not bounded to page',
  });
  assert.equal(scorePoint(largest, 0, structural, look, 21).verdict, 'fail');
  const missing = structuredClone(pairs);
  missing[0].review.temp = undefined as unknown as string[];
  assert.throws(() => scorePoint(largest, 0, missing, look, 21), /missing matched plan or lock review/);
  const zero = structuredClone(pairs);
  zero[0].eager.accessRows = 0;
  const score = scorePoint(largest, 0, zero, look, 21);
  assert.match(score.notEvaluated!, /nonpositive Eager denominator/);
  assert.equal(score.extendable, false);
});

test('a formal look with a nonpositive Eager denominator cannot be finalized', () => {
  const pairs = pointPairs(largest);
  pairs[0].eager.accessRows = 0;
  const withheld = timedResult([scorePoint(largest, 0, pairs, look, 21)], false, false);
  assert.equal(withheld.verdict, 'inconclusive');
  assert.equal(withheld.complete, false);
  assert.equal(withheld.evaluation.status, 'NOT EVALUATED');
  assert.ok(withheld.evaluation.reasons.includes('nonpositive Eager denominator for a reduction gate'));

  const unresolved = timedResult([scorePoint(largest, 0, pointPairs(largest), look, 21)], false, false);
  assert.equal(unresolved.verdict, 'inconclusive');
  assert.equal(unresolved.complete, true);
});

test('timed results serialize registered failures as FAIL even when other proof is missing', () => {
  const pairs = pointPairs(largest);
  pairs[0].eager.accessRows = 0;
  for (const pair of pairs) pair.c.latencyMs = 150;
  const rejected = timedResult([scorePoint(largest, 0, pairs, look, 21)], false, false);
  assert.equal(rejected.verdict, 'fail');
  assert.equal(rejected.complete, false);
  assert.deepEqual(rejected.evaluation, {
    status: 'FAIL', reasons: [`${pointId(largest)} failed a registered gate`],
  });
});

test('lifecycle scoring requires the exact scheduled probe count in each arm', () => {
  const single = cMatrix(true, true).find(p => p.lifecycle)!;
  for (const [point, expected] of [[single, 1], [largest, 2]] as const) {
    const pairs = pointPairs(point, 3);
    assert.equal(pairs[0].c.lifecycle!.probes.length, expected);
    assert.equal(scorePoint(point, 0, pairs, null, 3).lifecycle!.overlap.verdict, 'pass');
    for (const arm of ['eager', 'c'] as const) {
      const probes = pairs[0][arm].lifecycle!.probes;
      const last = probes.pop()!;
      assert.throws(() => scorePoint(point, 0, pairs, null, 3), /scheduled probe count/);
      probes.push(last, last);
      assert.throws(() => scorePoint(point, 0, pairs, null, 3), /scheduled probe count/);
      probes.pop();
    }
  }
});

test('refuse missing runtime role, switch, route and cell evidence, and keep rehearsals unscored', () => {
  const pairs = pointPairs(largest, 3);
  assert.equal(scorePoint(largest, 0, pairs, null, 3).rehearsal, 'pass');
  assert.equal(scorePoint(largest, 0, pairs, null, 3).verdict, 'inconclusive');
  const absentRole = structuredClone(pairs);
  delete absentRole[0].c.roles.multiSender10;
  assert.throws(() => scorePoint(largest, 0, absentRole, null, 3), /runtime role/);
  const wrongSwitch = structuredClone(pairs);
  wrongSwitch[0].c.multiSwitches[0] = { fixture: 0, other: 0 };
  assert.throws(() => scorePoint(largest, 0, wrongSwitch, null, 3), /arm evidence/);
  const wrongRoute = structuredClone(pairs);
  wrongRoute[0].c.route.pointers = 0;
  assert.throws(() => scorePoint(largest, 0, wrongRoute, null, 3), /unexpected route/);
  pairs[0].eager.reads.pop();
  assert.throws(() => scorePoint(largest, 0, pairs, null, 3), /missing or extra read cells/);
});

test('only eligible inconclusive points advance to the next frozen look', () => {
  const pairs = pointPairs(largest);
  pairs[0].c.writerWal.bytes = 150;
  const id = pointId(largest);
  const record = { score: scorePoint(largest, 0, pairs, look, 21), pairHash: '', pathHash: '' };
  const source: CResults = { complete: true, rehearsal: false, points: cMatrix(false), look, lookSchedule,
    readRepetitions: 21, selected: [id], records: { [id]: record } };
  assert.equal(nextLook(source, [id]), lookSchedule[1]);
  assert.throws(() => nextLook(source, [id, id]), /distinct/);
  assert.throws(() => nextLook({ ...source, selected: [] }, [id]), /eligible/);
  assert.throws(() => nextLook({ ...source, rehearsal: true }, [id]), /formal/);
  record.score.verdict = 'fail';
  assert.throws(() => nextLook(source, [id]), /already rejected/);
});
