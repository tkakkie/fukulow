import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grantsFile, pinnedReads, readSources, resolveArm, sha256 } from './paired-arms.ts';
import { pairedArmCommits } from './paired-pins.ts';
import { armOrder, channels, fullMembers, fullTopics, decisionAlpha, lookSchedule, oracleDifferences, pairedEstimate } from './paired-rules.ts';
import { evaluatePoint, evaluateRun, medianBounds, readGate, splitSenderWaits, writeGate, type Trial, type TrialPair } from './paired-gates.ts';
import { pairedSummary } from './paired-summary.ts';
import { planFlags, type Plan } from './plans.ts';
import { matrix, type Point } from './model.ts';
import { orderProbeChannels } from './multi-channel.ts';
import { readCells } from './reads.ts';
import { pointFrontier, trialEvidence } from './fixtures/trial-evidence.ts';

test('revision arm materializes and hashes all tracked migrations, grants and read sources', () => {
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
  const commit = git('rev-parse', 'HEAD').toString().trim();
  const tmp = mkdtempSync(join(tmpdir(), 'unread-arm-test-'));
  try {
    const pin = resolveArm(repo, commit.slice(0, 12), tmp);
    assert.equal(pin.commit, commit);
    const migrations = git('ls-tree', '-r', '--name-only', commit, 'server/migrations').toString()
      .trim().split('\n').filter(f => f.endsWith('.sql'));
    assert.ok(migrations.length > 0);
    const sources = readSources(file => git('show', `${commit}:server/src/${file}`).toString('utf8'));
    assert.deepEqual(Object.keys(pin.files).sort(), [...migrations, grantsFile, ...sources].sort());
    for (const [file, hash] of Object.entries(pin.files)) {
      const blob = git('show', `${commit}:${file}`);
      assert.deepEqual(readFileSync(join(tmp, file)), blob);
      assert.equal(hash, createHash('sha256').update(blob).digest('hex'));
    }
    assert.match(pinnedReads(tmp).counts, /message_mentions/);
    assert.match(pinnedReads(tmp).projection, /mention_page/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('the registered eager arm materializes the historical Member sources and preserves its read SQL', () => {
  const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const tree = mkdtempSync(join(tmpdir(), 'unread-arm-registered-'));
  try {
    // Arm d exists only on the branch of a closed PR, so this must not need it.
    const pin = resolveArm(repo, pairedArmCommits.eager, tree);
    assert.ok(Object.hasOwn(pin.files, 'server/src/auth/members.rs'));
    assert.ok(Object.hasOwn(pin.files, 'server/src/auth/history.rs'));
    const { counts, projection } = pinnedReads(tree);
    assert.equal(sha256(counts), '114482bc33313f94c2f239314319b8b340fa998ea0ec7c113c47bf112ce1d2d4');
    assert.equal(sha256(projection), 'bdd6fbf2323ad991e2e7c7d78c53f2a422ac22240230cf72d9b22c5e08ff506a');
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

test('each fresh pair has both arms and the starting arm alternates by repeat and point', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(repeat => armOrder(0, repeat)),
    [['eager', 'd'], ['d', 'eager'], ['eager', 'd'], ['d', 'eager'], ['eager', 'd']]);
  assert.deepEqual(armOrder(1, 0), ['d', 'eager']);
  const points = matrix(fullTopics, fullMembers);
  const estimate = pairedEstimate(points, 5, 21);
  assert.equal(points.length, 24);
  assert.equal(estimate.pairs, 120);
  assert.equal(estimate.armTrials, 240);
  assert.ok(estimate.minutes > 0);
});

test('estimate charges another access change and clone budget per arm trial without doubling reads', () => {
  const points = [{ operation: 'join', topics: 10, members: 1 }] as const;
  const estimate = pairedEstimate([...points], 5, 21);
  assert.deepEqual(estimate, { pairs: 5, armTrials: 10, positionWrites: 1100, multiChannelTrials: 10,
    multiChannelPositionWrites: 1100, frontierWriterTrials: 4, frontierPositionWrites: 440, minutes: 5 });
  const extension = pairedEstimate([...points], 5, 21, false);
  assert.equal(extension.frontierWriterTrials, 0);
  assert.equal(extension.frontierPositionWrites, 0);
  assert.equal(extension.minutes, 4);
});

test('median confidence limits use exact one-sided sign coverage over clone pairs', () => {
  assert.equal(medianBounds([0, 1, 2, 3], decisionAlpha), null);
  assert.deepEqual(medianBounds([4, 1, 3, 2, 0], decisionAlpha), { lower: 0, upper: 4, coverage: 31 / 32 });
  assert.deepEqual(medianBounds([9, 2, 7, 3, 8, 4, 5, 6], decisionAlpha), { lower: 3, upper: 8, coverage: 247 / 256 });
});

test('read gate distinguishes measurement uncertainty, reproducible slowdown and unresolved reads', () => {
  assert.equal(readGate(Array.from({ length: 5 }, () => [1, 1]), decisionAlpha).verdict, 'pass');
  assert.equal(readGate(Array.from({ length: 5 }, () => [1, 1.01]), decisionAlpha).verdict, 'fail');
  assert.equal(readGate([[1, 1], [1, 1], [1, 0.99], [1, 1], [1, 1.11]], decisionAlpha).verdict, 'inconclusive');
  assert.equal(readGate([[0, 0], [0, 0], [0, 0], [0, 0], [0, 0.1]], decisionAlpha).verdict, 'inconclusive');
  assert.equal(readGate([[10, 10], [10, 10], [10, 10], [10, 10], [10, 10.4]], decisionAlpha).verdict, 'pass');
  assert.equal(readGate([[1, 0.9]], decisionAlpha).verdict, 'inconclusive');
});

test('write gates enforce the 30% floor and flag WAL increases without a tolerance', () => {
  const five = (candidate: number): [number, number][] => Array.from({ length: 5 }, () => [100, candidate]);
  assert.equal(writeGate(five(70), decisionAlpha, 0.3).verdict, 'pass');
  assert.equal(writeGate(five(71), decisionAlpha, 0.3).verdict, 'fail');
  assert.equal(writeGate([...five(70).slice(0, 4), [100, 71]], decisionAlpha, 0.3).verdict, 'inconclusive');
  assert.equal(writeGate(five(100), decisionAlpha).verdict, 'pass');
  assert.equal(writeGate(five(101), decisionAlpha).verdict, 'fail');
  assert.equal(writeGate([...five(100).slice(0, 4), [100, 101]], decisionAlpha).verdict, 'inconclusive');
});

test('adjusted bounds can leave an unadjusted pass or fail inconclusive on the same data', () => {
  const { alpha } = lookSchedule[1];
  const oneIncrease: [number, number][] = Array.from({ length: 10 }, (_, i) => [1, i === 0 ? 1.2 : 1]);
  const oneTie: [number, number][] = Array.from({ length: 10 }, (_, i) => [1, i === 0 ? 1 : 1.2]);
  for (const gate of [writeGate, readGate]) {
    assert.equal(gate(oneIncrease, decisionAlpha).verdict, 'pass');
    assert.equal(gate(oneTie, decisionAlpha).verdict, 'fail');
    assert.equal(gate(oneIncrease, alpha).verdict, 'inconclusive');
    assert.equal(gate(oneTie, alpha).verdict, 'inconclusive');
  }
});

test('oracle requires Channel baselines, Topic positions, full projections and counts at both stages', () => {
  const oracle = {
    baselines: [{ initial_seq: 10 }],
    'baseline/counts': [{ unread: 2, mentions: 1 }],
    'baseline/projection': [[{ read_seq: 10 }]],
    'baseline/topic-positions': { sha256: 'before' },
    'sparse/baselines': [{ initial_seq: 10 }],
    'sparse/counts': [{ unread: 1, mentions: 0 }],
    'sparse/projection': [[{ read_seq: 12 }]],
    'sparse/topic-positions': { sha256: 'after' },
  };
  assert.deepEqual(oracleDifferences(oracle, structuredClone(oracle)), []);
  for (const key of Object.keys(oracle)) assert.deepEqual(oracleDifferences(oracle, { ...oracle, [key]: [] }), [key]);
  assert.deepEqual(oracleDifferences({}, {}).sort(), Object.keys(oracle).sort());
});

test('count relation, repeated materialization and temp I/O flags retain plan evidence', () => {
  const plan: Plan = { 'Execution Time': 1, Plan: {
    'Node Type': 'Nested Loop', 'Actual Rows': 1, 'Actual Loops': 1, 'Temp Written Blocks': 2, Plans: [
      { 'Node Type': 'Materialize', 'Actual Rows': 1000, 'Actual Loops': 100, Plans: [
        { 'Node Type': 'Index Scan', 'Relation Name': 'messages', 'Actual Rows': 100, 'Actual Loops': 1 },
      ] },
      { 'Node Type': 'Index Scan', 'Relation Name': 'topics', 'Actual Rows': 1, 'Actual Loops': 100 },
    ],
  } };
  assert.deepEqual(planFlags(plan, 'counts', 100, 1).map(f => f.kind), ['broad-rescan', 'count-messages', 'temp-io']);
  assert.deepEqual(planFlags(plan, 'projection', 100, 1).map(f => f.kind), ['broad-rescan', 'temp-io']);
});

const initialLook = lookSchedule[0];

const largestPublic = { operation: 'public', topics: 10_000, members: 1_000 } as const;
const smallerPublic = { operation: 'public', topics: 1_000, members: 1_000 } as const;
const readSession = {
  cacheCondition: 'Warm: one untimed execution per cell',
  preparedStatements: [{ name: 'counts', generic_plans: 44, custom_plans: 44 },
    { name: 'projection', generic_plans: 43, custom_plans: 42 }],
};

const sortedChannels = [3, 9, 1, 6, 5, 2, 7, 4, 8, 10].map((fixtureIndex, i) => ({ id: String(i), fixtureIndex }));
const channelSamples = (point: Point) => orderProbeChannels(point, sortedChannels).map(target => ({
  ...target, latencyMs: 3, baselineMs: 2, addedWaitMs: 1, observedWait: target.acquisitionIndex === 1,
}));

function pointPairs(point: Point, slowerTail = false, count: number = initialLook.cumulativePairs): TrialPair[] {
  const trial = (repeat: number, variant: Trial['variant'], slowerTail: boolean): Trial => ({
    ...point, repeat, variant, latencyMs: variant === 'eager' ? 100 : 60,
    ...trialEvidence(),
    senderMs: variant === 'eager' ? 110 : 70, senderBaselineMs: 10,
    rows: 10_001_000, insertedRows: 10_001_000, buffers: 0, walBytes: 200, writerWal: { bytes: 100, records: 10, fpi: 1 },
    holdMs: variant === 'eager' ? { lower: 10, upper: 11 } : { lower: 8, upper: 9 }, flags: {}, readSession,
    multiChannelSenders: channelSamples(point),
    reads: readCells.flatMap(cell => {
      const [stage, query, mode] = cell.split('/');
      return Array.from({ length: 21 }, (_, i) => ({ stage, query, mode, buffers: 0,
        ms: cell === 'sparse/counts/custom' && slowerTail && i >= 18 ? 1.05 : 1 }));
    }),
  });
  return Array.from({ length: count }, (_, repeat) => ({
    repeat, eager: trial(repeat, 'eager', false), d: trial(repeat, 'd', slowerTail), oracleDifferences: [],
  }));
}

function scorePoint(point: Point, pairs: TrialPair[], look: Parameters<typeof evaluatePoint>[2], reads: number) {
  return evaluatePoint(point, pairs, look, reads, pointFrontier(point));
}

test('formal and rehearsal scoring accept timed roles and separate frontier evidence', () => {
  const formal = scorePoint(largestPublic, pointPairs(largestPublic), initialLook, 21);
  const rehearsal = scorePoint(largestPublic, pointPairs(largestPublic, false, 2), null, 21);
  for (const result of [formal, rehearsal]) {
    assert.equal(result.runtimeRole.verdict, 'pass');
    assert.equal(result.frontierPath.verdict, 'pass');
    assert.equal(Object.keys(result.trialEvidence[0].roles).length, 16);
    assert.deepEqual(result.frontierEvidence.d.writer.after.bulk, { exists: true, calls: 1 });
    assert.deepEqual(result.eagerTrackingDiagnostic, { evidencePlMs: 125, timedNoneMedianMs: 100 });
    assert.ok(result.latency.deltas.every(delta => delta === -40));
  }
});

test('role gate refuses each disallowed role attribute in either arm', () => {
  for (const fields of [{ user: 'postgres' }, { bypass: true }, { super: true }, { owns: 1 }]) {
    for (const arm of ['eager', 'd'] as const) {
      const pairs = pointPairs(largestPublic);
      Object.assign(pairs.at(-1)![arm].roles.multiSender10, fields);
      assert.throws(() => scorePoint(largestPublic, pairs, initialLook, 21),
        new RegExp(`invalid runtime role evidence: .* ${arm} multiSender10`));
    }
  }
});

test('role gate refuses an omitted session or missing role attributes before scoring', () => {
  const pairs = pointPairs(largestPublic, false, 2);
  for (const key of Object.keys(pairs[0].eager.roles)) {
    const missing = structuredClone(pairs);
    delete missing[1].eager.roles[key];
    assert.throws(() => scorePoint(largestPublic, missing, null, 21), /missing runtime role evidence/);
  }
  const { owns: _, ...missingField } = pairs[1].d.roles.writerReader;
  pairs[1].d.roles.writerReader = missingField as Trial['roles'][string];
  assert.throws(() => scorePoint(largestPublic, pairs, null, 21), /invalid runtime role evidence/);
});

test('timed sessions require an observed track_functions setting of none', () => {
  for (const look of [initialLook, null]) {
    const pairs = pointPairs(largestPublic, false, look?.cumulativePairs ?? 2);
    for (const arm of ['eager', 'd'] as const) {
      const roles = pairs.at(-1)![arm].roles;
      for (const [key, role] of Object.entries(roles)) {
        for (const tracking of [{ trackFunctions: 'pl' }, { trackFunctions: 'all' }, {}]) {
          const { trackFunctions: _, ...attributes } = role;
          roles[key] = { ...attributes, ...tracking } as typeof role;
          assert.throws(() => scorePoint(largestPublic, pairs, look, 21),
            new RegExp(`invalid track_functions setting: .* ${arm} ${key} expected none`));
        }
        roles[key] = role;
      }
    }
    assert.equal(scorePoint(largestPublic, pairs, look, 21).runtimeRole.verdict, 'pass');
  }
});

test('frontier gate refuses incorrect settings or call deltas for either writer', () => {
  const point = { ...largestPublic, operation: 'join', members: 1 } as const;
  for (const look of [initialLook, null]) for (const key of ['writer', 'multiWriter'] as const) {
    const pairs = pointPairs(point, false, look?.cumulativePairs ?? 2);
    const evidence = pointFrontier(point);
    const evaluate = () => evaluatePoint(point, pairs, look, 21, evidence);
    const eager = evidence.eager[key];
    const d = evidence.d[key];
    eager.before.bulk = { exists: true, calls: 0 };
    eager.after.bulk = { exists: true, calls: 1 };
    assert.throws(evaluate, /invalid frontier path evidence: .* eager /);
    eager.before.bulk = eager.after.bulk = { exists: false, calls: 0 };
    eager.after.perRow.calls = 0;
    assert.throws(evaluate, /invalid frontier path evidence: .* eager /);
    eager.after.perRow.calls = 1;
    d.trackFunctions = 'none';
    assert.throws(evaluate, /invalid frontier path evidence: .* d /);
    d.trackFunctions = 'pl';
    d.before.bulk.calls = 20;
    for (const after of [20, 29, 31]) {
      d.after.bulk.calls = after;
      assert.throws(evaluate, /invalid frontier path evidence: .* d /);
    }
    d.after.bulk.calls = 30;
    d.after.perRow.calls = 1;
    assert.throws(evaluate, /invalid frontier path evidence: .* d /);
    d.after.perRow.calls = 0;
    assert.equal(evaluate().frontierPath.verdict, 'pass');
  }
});

test('frontier gate refuses missing point evidence, writer evidence or a counter before scoring', () => {
  for (const look of [initialLook, null]) {
    const pairs = pointPairs(largestPublic, false, look?.cumulativePairs ?? 2);
    const evaluate = (evidence: Parameters<typeof evaluatePoint>[4]) => evaluatePoint(largestPublic, pairs, look, 21, evidence);
    assert.throws(() => evaluate(undefined), /missing frontier path evidence/);
    for (const arm of ['eager', 'd'] as const) {
      const evidence = pointFrontier(largestPublic);
      Reflect.deleteProperty(evidence[arm], 'multiWriter');
      assert.throws(() => evaluate(evidence), /missing frontier path evidence: .* multiWriter/);
    }
    const evidence = pointFrontier(largestPublic);
    Reflect.deleteProperty(evidence.eager.writer.after, 'perRow');
    assert.throws(() => evaluate(evidence), /missing frontier path evidence: .* writer/);
  }
});

test('Eager tracking latency is diagnostic and can be unavailable', () => {
  const evidence = pointFrontier(largestPublic);
  Reflect.deleteProperty(evidence.eager.writer, 'latencyMs');
  const result = evaluatePoint(largestPublic, pointPairs(largestPublic), initialLook, 21, evidence);
  assert.equal(result.verdict, 'pass');
  assert.ok(pairedSummary([result], false, 'pass', 1).includes('| public / 10000 × 1000 | — | 100.000 |'));
});

test('every bound uses the frozen alpha for the point’s current look', () => {
  assert.ok(Object.isFrozen(lookSchedule));
  assert.deepEqual(lookSchedule.map(look => look.cumulativePairs), [5, 10, 25, 100]);
  assert.deepEqual(lookSchedule.map(look => look.alpha), [0.03125, 0.00625, 0.00625, 0.00625]);
  const total = lookSchedule.reduce((sum, look) => sum + look.alpha, 0);
  assert.ok(Math.abs(total - decisionAlpha) < Number.EPSILON);
  for (const look of lookSchedule) {
    assert.ok(Object.isFrozen(look));
    const result = scorePoint(smallerPublic, pointPairs(smallerPublic, false, look.cumulativePairs), look, 21);
    assert.deepEqual(result.look, look);
    const evidence = [
      result.latency.thresholdBounds, result.sender.thresholdBounds, result.walBytes.thresholdBounds,
      result.hold.pairedDeltaLower.bounds, result.hold.pairedDeltaUpper.bounds,
      result.multiChannel.affected.max.bounds, result.multiChannel.controls?.max.bounds,
      ...result.reads.flatMap(read => [read.median.bounds, read.p95.bounds]),
    ];
    const expected = medianBounds(result.latency.deltas, look.alpha)?.coverage;
    assert.ok(expected !== undefined && expected >= 1 - look.alpha);
    for (const bound of evidence) assert.equal(bound?.coverage, expected);
  }
});

test('the probe splits one affected Channel from nine controls and tracks Member lock order', () => {
  assert.equal(sortedChannels.length, channels);
  for (const operation of ['public', 'private-grant', 'guest-grant', 'regrant'] as const) {
    const point = { ...smallerPublic, operation };
    const samples = channelSamples(point);
    samples.find(s => s.fixtureIndex === 1)!.addedWaitMs = 20;
    assert.equal(samples[2].acquisitionIndex, 1);
    assert.deepEqual(splitSenderWaits(point, samples), { affected: [20], controls: Array(9).fill(1) });
  }
  for (const operation of ['join', 'reactivate'] as const) {
    const point = { operation, topics: 10, members: 1 };
    const samples = channelSamples(point);
    assert.deepEqual(samples.map(s => s.acquisitionIndex), Array.from({ length: channels }, (_, i) => i + 1));
    assert.deepEqual(splitSenderWaits(point, samples), { affected: Array(channels).fill(1), controls: [] });
    assert.equal(scorePoint(point, pointPairs(point), initialLook, 21).multiChannel.controls, null);
  }
});

test('sender wait splitting refuses a dropped sample', () => {
  const samples = channelSamples(smallerPublic).slice(0, -1);
  assert.throws(() => splitSenderWaits(smallerPublic, samples), /missing or invalid multi-Channel sender samples/);
});

test('sender wait splitting refuses non-finite added waits', () => {
  const samples = channelSamples(smallerPublic);
  for (const addedWaitMs of [NaN, Infinity]) {
    samples[0].addedWaitMs = addedWaitMs;
    assert.throws(() => splitSenderWaits(smallerPublic, samples), /missing or invalid multi-Channel sender samples/);
  }
});

test('each multi-Channel maximum gates the point with zero tolerance', () => {
  for (const group of ['affected', 'controls'] as const) {
    const isControl = group === 'controls';
    const pairs = pointPairs(smallerPublic);
    const evaluate = () => scorePoint(smallerPublic, pairs, initialLook, 21);
    const increase = (pair: TrialPair) => {
      pair.d.multiChannelSenders.find(s => (s.acquisitionIndex === null) === isControl)!.addedWaitMs = 2;
    };
    assert.equal(evaluate().multiChannel[group]?.gate.verdict, 'pass');
    assert.equal(evaluate().verdict, 'pass');
    increase(pairs[0]);
    assert.equal(evaluate().multiChannel[group]?.gate.verdict, 'inconclusive');
    assert.equal(evaluate().verdict, 'inconclusive');
    for (const pair of pairs) increase(pair);
    const result = evaluate();
    assert.equal(result.multiChannel[group]?.gate.verdict, 'fail');
    assert.equal(result.multiChannel[group]?.max.d.median, 2);
    assert.equal(result.multiChannel[group]?.median.d.median, isControl ? 1 : 2);
    assert.equal(result.verdict, 'fail');
  }
});

test('point evaluation keeps tail and oracle failures separate and refuses mispaired trials', () => {
  const point = largestPublic;
  const pairs = (slowerTail: boolean) => pointPairs(point, slowerTail);
  assert.equal(scorePoint(point, pairs(false), initialLook, 21).verdict, 'pass');
  assert.throws(() => scorePoint(point, pairs(false).slice(0, 4), initialLook, 21), /scheduled pairs/);
  const tail = scorePoint(point, pairs(true), initialLook, 21);
  assert.equal(tail.verdict, 'fail');
  const cell = tail.reads.find(r => r.cell === 'sparse/counts/custom');
  assert.equal(cell?.medianGate.verdict, 'pass');
  assert.equal(cell?.p95Gate.verdict, 'fail');
  const badOracle = pairs(false);
  badOracle[0].oracleDifferences.push('sparse/projection');
  assert.equal(scorePoint(point, badOracle, initialLook, 21).correctness.verdict, 'fail');
  assert.throws(() => scorePoint(point, pairs(false).reverse(), initialLook, 21), /scheduled pairs/);
});

test('largest public point fails with a 20% reduction in both write latencies', () => {
  const pairs = pointPairs(largestPublic);
  for (const { d } of pairs) {
    d.latencyMs = 80;
    d.senderMs = 90;
  }
  const result = scorePoint(largestPublic, pairs, initialLook, 21);
  assert.equal(result.latency.gate.verdict, 'fail');
  assert.equal(result.sender.gate.verdict, 'fail');
  assert.equal(result.verdict, 'fail');
});

test('smaller public point passes with a 10% reduction in both write latencies', () => {
  const pairs = pointPairs(smallerPublic);
  for (const { d } of pairs) {
    d.latencyMs = 90;
    d.senderMs = 100;
  }
  const result = scorePoint(smallerPublic, pairs, initialLook, 21);
  assert.equal(result.latency.gate.verdict, 'pass');
  assert.equal(result.sender.gate.verdict, 'pass');
  assert.equal(result.verdict, 'pass');
});

test('#135 hold gates every point with zero tolerance and accounts for bracket overlap', () => {
  for (const point of [smallerPublic, largestPublic]) {
    const pairs = pointPairs(point);
    for (const { d } of pairs) d.holdMs = { lower: 9, upper: 9.9 };
    assert.equal(scorePoint(point, pairs, initialLook, 21).verdict, 'pass');
    for (const { d } of pairs) d.holdMs = { lower: 10.5, upper: 11.5 };
    assert.equal(scorePoint(point, pairs, initialLook, 21).verdict, 'inconclusive');
    for (const { d } of pairs) d.holdMs = { lower: 11.1, upper: 12 };
    assert.equal(scorePoint(point, pairs, initialLook, 21).verdict, 'fail');
  }
});

test('a passing SQL oracle cannot clear the separate-transaction race gate', () => {
  const point = scorePoint(largestPublic, pointPairs(largestPublic), initialLook, 21);
  assert.equal(point.correctness.verdict, 'pass');
  assert.equal(point.verdict, 'pass');
  assert.equal(evaluateRun([point]), 'inconclusive');
  assert.equal(evaluateRun([{ ...point, verdict: 'fail' }]), 'fail');
  const summary = pairedSummary([point], false, evaluateRun([point]), 1);
  assert.match(summary, /Separate-transaction revoke\/regrant gate: \*\*inconclusive\*\*/);
  assert.match(summary, /frontier\/races\.rs::revoke_regrant_fences_lifetimes/);
});

test('largest public point applies the 30% sender floor to added wait', () => {
  const pairs = pointPairs(largestPublic);
  for (const { eager, d } of pairs) {
    eager.senderBaselineMs = d.senderBaselineMs = 100;
    eager.senderMs = 200;
    d.senderMs = 165;
  }
  const result = scorePoint(largestPublic, pairs, initialLook, 21);
  assert.equal(result.sender.gate.verdict, 'pass');
  assert.equal(result.sender.eager.median, 100);
  assert.equal(result.sender.d.median, 65);
  assert.equal(result.verdict, 'pass');
});

test('summary reports the reason and pair count for inconclusive write and read gates', () => {
  const pairs = pointPairs(smallerPublic);
  const { eager, d } = pairs[0];
  d.latencyMs = eager.latencyMs + 0.05;
  d.senderMs = eager.senderMs + 0.05;
  d.writerWal.bytes = eager.writerWal.bytes + 1;
  for (const read of d.reads) read.ms += 0.2;
  d.flags['baseline/counts/custom'] = [{ kind: 'temp-io', node: 'Sort', detail: 'wrote blocks' }];
  const result = scorePoint(smallerPublic, pairs, initialLook, 21);
  const summary = pairedSummary([result], false, result.verdict, 1);
  for (const metric of ['access change', 'sender added wait', 'WAL bytes']) {
    const row = summary.split('\n').find(line => line.includes(`| ${metric} |`));
    assert.match(row ?? '', /inconclusive \(upper bound allows an increase, 5 paired repeats\)/);
  }
  const readRow = summary.split('\n').find(line => line.includes('| baseline/counts/custom |'));
  const unresolvedRead = 'inconclusive (unstable or insufficient precision at the uncertainty allowance, 5 paired repeats)';
  assert.ok(readRow?.endsWith(`${unresolvedRead} / ${unresolvedRead} / inconclusive (temp I/O requires plan review, 5 paired repeats) |`));
});

test('summary records the warm-cache condition and per-statement counters for each trial', () => {
  const pairs = pointPairs(smallerPublic);
  pairs[0].d.readSession = { ...readSession, preparedStatements: [{ name: 'projection', generic_plans: 41, custom_plans: 40 }] };
  const result = scorePoint(smallerPublic, pairs, initialLook, 21);
  const summary = pairedSummary([result], false, result.verdict, 1);
  assert.match(summary, /eager #1 \| Warm: one untimed execution per cell \| counts \(44 \/ 44\), projection \(43 \/ 42\)/);
  assert.match(summary, /d #1 \| Warm: one untimed execution per cell \| projection \(41 \/ 40\)/);
});

test('the multi-Channel synchronisation limitation appears in every summary', () => {
  for (const pilot of [false, true]) {
    const summary = pairedSummary([], pilot, 'inconclusive', 1);
    assert.match(summary, /## Limitations\n\n- Artificial synchronisation before writer COMMIT can add sender wait that differs between Eager and D/);
    assert.match(summary, /multi-Channel sender gates measure wait under this synchronisation and do not establish production behaviour/);
  }
});
