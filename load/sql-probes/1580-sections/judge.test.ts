import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectedMembers } from '../1579-channel-list/judge.ts';
import { checkLayout } from './body.ts';
import { fixtureChannelIds, type Variant } from './fixture.ts';
import { judge, type Arm, type Evidence, type Measurement } from './judge.ts';
import { clients, order, workload } from './options.ts';

const channels = fixtureChannelIds(), plan = workload();
const makeB = (variant: Variant, i: number) => checkLayout(Buffer.from(JSON.stringify({
  generation: String(i), sections: [], other_channel_ids: channels,
  ...(variant !== 'base' && { muted_channel_ids: variant === 'W0' ? [] : channels }),
})), channels, variant);

function measurement(variant: Variant): Measurement {
  const latency = { p50: 10, p95: 20, p99: 25 };
  const bodies = expectedMembers.map((_, i) => makeB(variant, i));
  const window = (level: number, samples: number, warmups: number, duration: number) => ({
    clients: level, duration, sampleCount: samples * level, warmupCount: warmups,
    failures: 0, bad200: 0, latency: { ...latency }, tps: duration ? 100 : null,
    statuses: { '200': samples * level + warmups },
    memberResults: expectedMembers.slice(0, level).map((memberId, i) => ({
      memberId, sampleCount: samples, successes: samples + warmups, problems: [], bodies: [{ ...bodies[i] }],
    })),
  });
  return {
    sql: { roleChecked: true, serial: {
      plainSamples: Array(plan.sqlPairs).fill(10), plain: { ...latency },
      statements: Array.from({ length: variant === 'base' ? 5 : 6 }, () => ({
        plainMs: Array(plan.sqlPairs).fill(1), explainMs: Array(plan.sqlPairs).fill(2), execution: { ...latency },
      })),
    }, levels: clients.map(level => ({ clients: level, seconds: plan.seconds, transactions: 300, tps: 100,
      latency: { median: 10, p95: 20, p99: 25 } })) },
    http: { serial: window(1, plan.httpSerial, plan.httpWarmups, 0), levels: clients.map(n => window(n, 20, 0, plan.seconds)) },
    ...(variant !== 'W1' && { capture: { sample: [200, 10, bodies[0].bytes], evidence: bodies[0] } }),
  };
}

function evidence(mode: Evidence['mode'] = 'formal'): Evidence {
  const arm = (kind: Arm['kind']): Arm => ({
    kind, sha: kind, imageId: 'image', revision: kind, loadSha256: 'same',
    fixture: { members: plan.members, unreadTopics: plan.unreadTopics, channels: [...channels],
      memberIds: [...expectedMembers], member: expectedMembers[0] },
    measurements: kind === 'base' ? { base: measurement('base') } : { W0: measurement('W0'), W1: measurement('W1') },
  });
  return { mode, base: 'base', candidate: 'candidate', loadSha256: 'same',
    pairs: order(mode).map(pair => pair.map(arm)), errors: [],
    claimed: true, released: true, cleaned: true, placement: true, frequency: true };
}

const variant = (e: Evidence, type: Variant, index = 0) => e.pairs[index]
  .find(arm => arm.kind === (type === 'base' ? type : 'candidate'))!.measurements[type]!;

test('inclusive limits are evaluated as the median of ratios within the fixed B/A, A/B, B/A pairs', () => {
  const e = evidence();
  assert.deepEqual(e.pairs.map(pair => pair.map(arm => arm.kind)), [
    ['base', 'candidate'], ['candidate', 'base'], ['base', 'candidate'],
  ]);
  for (const [i, scale] of [100, 1, 10].entries()) {
    const b = variant(e, 'base', i), w0 = variant(e, 'W0', i), w1 = variant(e, 'W1', i);
    b.http.serial.latency!.p50 = b.sql.serial.plain.p50 = scale;
    w0.http.serial.latency!.p50 = w0.sql.serial.plain.p50 = [105, 10, 10.5][i];
    w1.http.serial.latency!.p50 = [110, 15, 11][i];
    for (const row of w0.sql.levels) { row.tps = i === 1 ? 1 : 90; row.latency.p95 = i === 1 ? 99 : 22; }
    for (const row of w0.http.levels) { row.tps = i === 1 ? 1 : 90; row.latency!.p95 = i === 1 ? 99 : 22; }
    for (const row of w1.http.levels) row.latency!.p95 = i === 1 ? 99 : 24;
  }
  const result = judge(e);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.medians!.W0.serial, { httpP50: 1.05, sqlPlainP50: 1.05 });
  assert.equal(result.medians!.W1.serial.httpP50, 1.10);
  for (const [name, lane] of Object.entries({ HTTP: result.medians!.W0.http, pgbench: result.medians!.W0.pgbench })) {
    assert.ok(lane.every(row => row.tps === 0.90 && row.p95 === 1.10), name);
  }
  assert.ok(result.medians!.W1.http.every(row => row.p95 === 1.20));
});

const ratioFailures: [string, Variant, (m: Measurement) => void][] = [
  ['W0 HTTP serial', 'W0', m => { m.http.serial.latency!.p50 = 10.51; }],
  ['W0 SQL serial', 'W0', m => { m.sql.serial.plain.p50 = 10.51; }],
  ['W1 HTTP serial', 'W1', m => { m.http.serial.latency!.p50 = 11.01; }],
  ...clients.flatMap((level, i): typeof ratioFailures => [
    [`W0 HTTP ${level} TPS`, 'W0', m => { m.http.levels[i].tps = 89.99; }],
    [`W0 HTTP ${level} p95`, 'W0', m => { m.http.levels[i].latency!.p95 = 22.01; }],
    [`W0 pgbench ${level} TPS`, 'W0', m => { m.sql.levels[i].tps = 89.99; }],
    [`W0 pgbench ${level} p95`, 'W0', m => { m.sql.levels[i].latency.p95 = 22.01; }],
    [`W1 HTTP ${level} p95`, 'W1', m => { m.http.levels[i].latency!.p95 = 24.01; }],
  ]),
];
for (const [name, type, mutate] of ratioFailures) test(name + ' independently fails above or below its bound', () => {
  const e = evidence();
  mutate(variant(e, type));
  assert.equal(judge(e).verdict, 'PASS', 'one ratio outlier');
  mutate(variant(e, type, 2));
  const result = judge(e);
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.fails.length, 1);
});

for (const [i, level] of clients.entries()) test('one non-200 W1 HTTP response fails at ' + level + ' clients', () => {
  const e = evidence();
  const window = variant(e, 'W1', 2).http.levels[i];
  window.bad200 = 1;
  window.statuses['204'] = 1;
  assert.equal(judge(e).verdict, 'FAIL');
  window.failures = 1;
  window.statuses['500'] = 1;
  assert.equal(judge(e).verdict, 'FAIL');
});

test('a W1 level with all requests unsuccessful still fails the HTTP 200 gate', () => {
  const e = evidence();
  const window = variant(e, 'W1').http.levels[0];
  window.bad200 = window.failures = window.sampleCount;
  window.latency = null;
  window.tps = 0;
  window.statuses = { '500': window.sampleCount };
  window.memberResults[0].successes = 0;
  window.memberResults[0].bodies = [];
  const result = judge(e);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.invalid, []);
  assert.deepEqual(result.fails, ['Pair 1 W1 HTTP 1 clients missed 100% HTTP 200']);
  assert.equal(result.medians, null);
});

test('reported metrics and W1 serial 2xx statuses add no gates', () => {
  const e = evidence();
  for (const i of [0, 1, 2]) {
    const w0 = variant(e, 'W0', i), w1 = variant(e, 'W1', i);
    w1.http.serial.bad200 = 1;
    w1.http.serial.statuses['200']--;
    w1.http.serial.statuses['201'] = 1;
    w1.http.serial.memberResults[0].successes--;
    w1.http.serial.latency!.p95 = 999;
    w1.sql.serial.plain.p50 = 999;
    for (const row of w1.sql.levels) { row.tps = 1; row.latency.p95 = 999; }
    for (const row of w0.http.levels) row.latency!.p99 = 999;
    for (const row of w1.http.levels) { row.tps = 1; row.latency!.p99 = 999; }
  }
  assert.equal(judge(e).verdict, 'PASS');
});

const candidateErrorWindows: [string, (e: Evidence) => void][] = [
  ['W0 HTTP serial', e => { variant(e, 'W0').http.serial.failures = 1; }],
  ...clients.map((level, i): [string, (e: Evidence) => void] => [
    `W0 HTTP ${level} clients`, e => { variant(e, 'W0').http.levels[i].failures = 1; },
  ]),
  ['W1 HTTP serial', e => { variant(e, 'W1').http.serial.failures = 1; }],
  ['W0 HTTP capture non-2xx', e => { variant(e, 'W0').capture = { sample: [500, 1, 0], evidence: null }; }],
  ['W0 HTTP capture timeout after status', e => {
    variant(e, 'W0').capture = { sample: [200, 1000, null, 'timeout'], evidence: null };
  }],
];
for (const [name, mutate] of candidateErrorWindows) test(name + ' with an HTTP error is INVALID', () => {
  const e = evidence();
  mutate(e);
  const result = judge(e);
  assert.equal(result.verdict, 'INVALID');
  assert.match(result.invalid.join('\n'), /non-2xx response or transport failure/);
  assert.deepEqual(result.fails, []);
  assert.equal(result.pairs[0], undefined);
  assert.equal(result.medians, null);
});

const invalidCases: [string, (e: Evidence) => void, RegExp][] = [
  ['nonzero exit', e => { e.errors.push('nonzero exit'); }, /nonzero exit/],
  ['setup failure', e => { e.errors.push('fixture seed failed'); e.pairs = []; }, /fixture seed failed/],
  ['teardown', e => { e.cleaned = false; }, /Containers left/],
  ['claim', e => { e.claimed = false; }, /HOST-BUSY claim/],
  ['release', e => { e.released = false; }, /HOST-BUSY claim or release/],
  ['placement', e => { e.placement = false; }, /placement/],
  ['frequency', e => { e.frequency = false; }, /frequency/],
  ['revision', e => { e.pairs[0][1].revision = 'unexpected'; }, /image revision/],
  ['load pin', e => { e.pairs[0][1].loadSha256 = 'unexpected'; }, /load\//],
  ['missing pair', e => { e.pairs.pop(); }, /Pair missing/],
  ['missing arm', e => { e.pairs[1].pop(); }, /Arm missing/],
  ['arm order', e => { e.pairs[1].reverse(); }, /out of order/],
  ['missing variant', e => { delete e.pairs[0][1].measurements.W1; }, /W1 measurement missing/],
  ['missing SQL level', e => { variant(e, 'W1').sql.levels.pop(); }, /pgbench level/],
  ['missing HTTP level', e => { variant(e, 'W0').http.levels.pop(); }, /HTTP level/],
  ['missing W1 level latency with a successful sample', e => { variant(e, 'W1').http.levels[0].latency = null; }, /HTTP level/],
  ['missing plain transaction sample', e => { variant(e, 'W0').sql.serial.plainSamples.pop(); }, /SQL serial/],
  ['missing EXPLAIN sample', e => { variant(e, 'W1').sql.serial.statements[5].explainMs.pop(); }, /SQL serial/],
  ['missing HTTP serial sample', e => { variant(e, 'W1').http.serial.sampleCount--; }, /HTTP serial/],
  ['missing HTTP warm-up', e => { variant(e, 'base').http.serial.warmupCount--; }, /HTTP serial/],
  ['missing capture', e => { delete variant(e, 'W0').capture; }, /capture missing/],
  ['missing Member sample', e => { variant(e, 'W0').http.levels[3].memberResults[15].sampleCount = 0; }, /has no samples/],
  ['missing successful Member body', e => { variant(e, 'W0').http.levels[3].memberResults[15].bodies = []; }, /body sample missing/],
  ['fixture shape', e => { e.pairs[0][0].fixture.channels.pop(); }, /fixture shape/],
  ['fixture Member order', e => { e.pairs[0][0].fixture.memberIds.reverse(); }, /fixture Member order/],
  ['HTTP Member order', e => { variant(e, 'W1').http.levels[3].memberResults.reverse(); }, /HTTP 16 clients Member order/],
  ['role or RLS', e => { variant(e, 'W0').sql.roleChecked = false; }, /role or RLS/],
  ['outside-muted layout content', e => { variant(e, 'W1').http.levels[3].memberResults[15].bodies[0].content = 'changed'; }, /layout content differs/],
  ['W0 exact bytes per Member', e => { variant(e, 'W0').http.levels[3].memberResults[15].bodies[0].raw = 'changed'; }, /23 bytes/],
  ['W1 accessible ordinary Channel set', e => {
    variant(e, 'W1').http.levels[3].memberResults[15].problems.push('W1 muted_channel_ids differs from expected set');
  }, /muted_channel_ids differs/],
  ['base non-2xx in capture', e => { variant(e, 'base').capture!.sample = [404, 10, 1]; }, /non-2xx/],
  ['base non-2xx in serial or warm-ups', e => { variant(e, 'base').http.serial.failures = 1; }, /non-2xx/],
  ['base non-2xx in concurrent window', e => { variant(e, 'base').http.levels[3].failures = 1; }, /non-2xx/],
];
for (const [name, mutate, reason] of invalidCases) test(name + ' is INVALID with no scored verdict', () => {
  const e = evidence();
  // INVALID wins even when an independent criterion fails.
  variant(e, 'W1').http.levels[0].bad200 = 1;
  mutate(e);
  const result = judge(e);
  assert.equal(result.verdict, 'INVALID');
  assert.match(result.invalid.join('\n'), reason);
});

for (const mode of ['smoke', 'rehearsal'] as const) test(mode + ' is NOT EVIDENCE', () => {
  const e = evidence(mode);
  assert.equal(e.pairs.length, 1);
  assert.equal(judge(e).verdict, 'NOT EVIDENCE');
});
