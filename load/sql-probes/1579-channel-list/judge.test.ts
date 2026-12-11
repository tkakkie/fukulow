import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measuredCpus, sets796 } from '../../harness-core/frequency-layout.ts';
import { counterWork, referenceRates } from '../519-unread-counts/frequency-evidence.ts';
import { block, evidence as counterEvidence, session } from '../519-unread-counts/frequency-fixture.ts';
import type { Variant } from './body.ts';
import { frequencyChecks } from './frequency.ts';
import { judge, type Arm, type Evidence, type Measurement } from './judge.ts';
import { selectMembers } from './members.ts';
import { clients, order } from './options.ts';

const seconds = 30, count = 200, samples = 20;
const memberIds = selectMembers(16).map(member => member.memberId);
function measurement(variant: Variant): Measurement {
  const latency = { p50: 10, p95: 20, p99: 25 };
  const body = { bytes: 10_000 + (variant === 'W0' ? 19 * count : variant === 'W1' ? 1017 * count : 0), content: 'same' };
  const members = (level: number, sampleCount: number, warmups: number) => memberIds.slice(0, level).map((memberId, i) => ({
    memberId, sampleCount, successes: sampleCount + warmups, problems: [],
    bodies: [{ bytes: body.bytes + i, content: body.content + (i || '') }],
  }));
  const http = { clients: 1, duration: 0, sampleCount: 200, warmupCount: 20, failures: 0, bad200: 0,
    latency, tps: null, memberResults: members(1, 200, 20), statuses: { '200': 220 } };
  return {
    sql: { serial: { plainSamples: Array(samples).fill(10), plain: latency, explainSamples: Array(samples).fill(10),
      explain: latency, execution: latency },
    levels: clients.map(level => ({ clients: level, seconds, transactions: 300, tps: 100,
      latency: { median: 10, p95: 20, p99: 25 } })) },
    http: { serial: http, levels: clients.map(level => ({ ...http, clients: level, duration: seconds, tps: 100, warmupCount: 0,
      sampleCount: 20 * level, memberResults: members(level, 20, 0), statuses: { '200': 20 * level } })) },
    capture: { sample: [200, 10, body.bytes], evidence: body },
    roleChecked: true,
  };
}

function evidence(): Evidence {
  const arm = (kind: Arm['kind']): Arm => ({
    kind, sha: kind, revision: kind, imageId: 'image', loadSha256: 'same',
    fixture: { channels: Array(count).fill('channel'), members: 4000, unreadTopics: 108, member: memberIds[0], memberIds: [...memberIds] },
    measurements: kind === 'base' ? { base: measurement('base') } : { W0: measurement('W0'), W1: measurement('W1') },
  });
  return { mode: 'formal', base: 'base', candidate: 'candidate', loadSha256: 'same', pairs: order('formal').map(pair => pair.map(arm)),
    errors: [], claimed: true, released: true, placement: true, frequency: true, cleaned: true };
}

const candidate = (e: Evidence) => e.pairs.map(pair => pair.find(arm => arm.kind === 'candidate')!);
const baseline = (e: Evidence) => e.pairs.map(pair => pair.find(arm => arm.kind === 'base')!);

function cpuWork(options?: Parameters<typeof block>[1]) {
  const { counters, pgbenchWindow } = block(1, options);
  const { calibration, before } = counterEvidence;
  return counterWork(counters, 1, pgbenchWindow.endMs - pgbenchWindow.startMs, session, calibration.identity,
    before, referenceRates(calibration), false).work;
}

const frequency = () => frequencyChecks({ server: ['1850000000', '1'], client: ['1850000000', '1'] });

function assertFrequencyInvalid(checks: ReturnType<typeof frequencyChecks>) {
  const e = evidence();
  assert.equal(judge(e).verdict, 'PASS');
  const result = judge({ ...e, frequency: checks.valid() });
  assert.equal(result.verdict, 'INVALID');
  assert.deepEqual(result.invalid, ['#796 frequency check failed']);
}

for (const set of ['server', 'client'] as const) {
  test(`a ${set} median below its reviewed floor makes the run INVALID`, () => {
    const checks = frequency();
    const result = checks.check('pgbench-4', cpuWork({ ratios: cpu => sets796[set].includes(cpu) ? [9n, 10n] : [1n, 1n] }));
    assert.deepEqual(result.reasons, [`#796 F7 ${set} median below reviewed floor`]);
    assertFrequencyInvalid(checks);
  });
}

test('F5 throttling above the absolute floors makes the run INVALID', () => {
  const checks = frequency();
  assert.deepEqual(checks.check('pgbench-4', cpuWork()).reasons, []);
  assert.deepEqual(checks.check('pgbench-4', cpuWork({ ratios: () => [19n, 20n] })).reasons, []);
  assert.deepEqual(checks.check('pgbench-4', cpuWork({ ratios: () => [94n, 100n] })).reasons,
    ['#796 F5 throttled server', '#796 F5 throttled client']);
  assertFrequencyInvalid(checks);
});

test('throttling confined to the candidate client set makes the run INVALID', () => {
  const checks = frequency();
  const base = cpuWork();
  const w0 = cpuWork({ ratios: cpu => sets796.client.includes(cpu) ? [94n, 100n] : [1n, 1n] });
  assert.deepEqual(checks.check('http-16', base).reasons, []);
  assert.deepEqual(checks.check('http-16', w0).reasons, ['#796 F5 throttled client']);
  assert.deepEqual(checks.check('http-16', base).reasons, []);
  assertFrequencyInvalid(checks);
});

test('F4 requires half-set coverage and common CPUs on concurrent windows', () => {
  const checks = frequency();
  const shifted = cpuWork({ mperf: cpu => cpu >= 8 && measuredCpus.includes(cpu) ? 2_800_000_000n : 0n });
  assert.deepEqual(checks.check('http-serial', cpuWork({ mperf: () => 0n })).reasons, []);
  assert.deepEqual(checks.check('http-4', cpuWork()).reasons, []);
  assert.deepEqual(checks.check('pgbench-4', shifted).reasons, []);
  const sparse = cpuWork({ mperf: cpu => cpu < 8 && measuredCpus.includes(cpu) && cpu !== 1 ? 2_800_000_000n : 0n });
  assert.deepEqual(checks.check('http-1', sparse).reasons, ['#796 F4 client coverage 2/6']);
  assert.deepEqual(checks.check('http-4', shifted).reasons, ['#796 F4 server common coverage 0/6', '#796 F4 client common coverage 0/6']);
  assertFrequencyInvalid(checks);
});

test('F5 median bounds that straddle the throttle limit make the run INVALID', () => {
  const checks = frequency();
  const mperf = (cpu: number) => measuredCpus.includes(cpu) ? 2_800_000_000n : 0n;
  assert.deepEqual(checks.check('http-8', cpuWork({ mperf })).reasons, []);
  const uncertain = cpuWork({ mperf: cpu => [1, 3].includes(cpu) ? 0n : mperf(cpu),
    ratios: cpu => [5, 9].includes(cpu) ? [94n, 100n] : [1n, 1n] });
  assert.deepEqual(checks.check('http-8', uncertain).reasons, ['#796 F5 client median bounds straddle 19/20']);
  assertFrequencyInvalid(checks);
});

test('W0 uses ratios within pairs before taking a median, with inclusive limits', () => {
  const e = evidence();
  const w0 = candidate(e).map(arm => arm.measurements.W0!);
  for (const i of [0, 1, 2]) {
    const b = baseline(e)[i].measurements.base!;
    // Each independent metric gets one outlier. This also distinguishes ratio-of-medians.
    const scale = [100, 1, 10][i];
    b.http.serial.latency = { p50: scale, p95: 200, p99: 300 };
    w0[i].http.serial.latency = { p50: [105, 10, 10.5][i], p95: 500, p99: 1000 };
    b.sql.serial.plain = { p50: scale, p95: 200, p99: 300 };
    w0[i].sql.serial.plain = { p50: [105, 10, 10.5][i], p95: 500, p99: 1000 };
    for (const row of w0[i].http.levels) { row.tps = i === 1 ? 1 : 90; row.latency = { p50: 10, p95: i === 1 ? 200 : 22, p99: 300 }; }
    for (const row of w0[i].sql.levels) { row.tps = i === 1 ? 1 : 90; row.latency = { median: 10, p95: i === 1 ? 200 : 22, p99: 300 }; }
  }
  const result = judge(e);
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.medians!.W0.serial, { httpP50: 1.05, sqlPlainP50: 1.05 });
  assert.equal(result.medians!.W0.http[3].p95, 1.1);
});

test('each W0 gate independently produces FAIL', () => {
  const mutations: ((m: Measurement) => void)[] = [
    m => { m.http.serial.latency = { p50: 11, p95: 11, p99: 11 }; },
    m => { m.sql.serial.plain = { p50: 11, p95: 11, p99: 11 }; },
    ...clients.flatMap((_, i) => [
      (m: Measurement) => { m.sql.levels[i].tps = 89; },
      (m: Measurement) => { m.sql.levels[i].latency.p95 = 23; },
      (m: Measurement) => { m.http.levels[i].tps = 89; },
      (m: Measurement) => { m.http.levels[i].latency = { p50: 10, p95: 23, p99: 25 }; },
    ]),
  ];
  for (const mutate of mutations) {
    const e = evidence();
    for (const arm of candidate(e).slice(0, 2)) mutate(arm.measurements.W0!);
    assert.equal(judge(e).verdict, 'FAIL');
  }
});

test('W1 ratios have no gate, but every W1 HTTP level in every pair meets absolute limits', () => {
  const e = evidence();
  const w1 = candidate(e)[1].measurements.W1!;
  for (const row of w1.sql.levels) { row.latency.p95 = 900; row.tps = 1; }
  for (const row of w1.http.levels) { row.latency = { p50: 80, p95: 100, p99: 250 }; row.tps = 1; }
  assert.equal(judge(e).verdict, 'PASS');
  const row = w1.http.levels[3];
  row.latency = { p50: 80, p95: 101, p99: 250 };
  assert.equal(judge(e).verdict, 'FAIL');
  row.latency = { p50: 80, p95: 100, p99: 251 };
  assert.equal(judge(e).verdict, 'FAIL');
  row.latency.p99 = 250;
  row.bad200 = 1;
  assert.equal(judge(e).verdict, 'FAIL');
});

test('exit, teardown, host, provenance, shape, sample, role and body problems are INVALID', () => {
  const mutations: ((e: Evidence) => void)[] = [
    e => { e.errors.push('command failed'); },
    e => { e.cleaned = false; },
    e => { e.claimed = false; },
    e => { e.released = false; },
    e => { e.placement = false; },
    e => { e.frequency = false; },
    e => { baseline(e)[0].revision = 'other'; },
    e => { candidate(e)[0].loadSha256 = 'other'; },
    e => { e.pairs.pop(); },
    e => { e.pairs[0].pop(); },
    e => { e.pairs[0].reverse(); },
    e => { delete candidate(e)[0].measurements.W1; },
    e => { candidate(e)[0].measurements.W1!.sql.levels.pop(); },
    e => { candidate(e)[0].measurements.W0!.http.levels[0].sampleCount = 0; },
    e => { candidate(e)[0].measurements.W0!.sql.serial.plainSamples.pop(); },
    e => { candidate(e)[0].measurements.W0!.http.serial.sampleCount--; },
    e => { baseline(e)[0].fixture.channels.pop(); },
    e => { baseline(e)[0].fixture.unreadTopics--; },
    e => { baseline(e)[0].measurements.base!.roleChecked = false; },
    e => { candidate(e)[0].measurements.W0!.capture.evidence!.content = 'other'; },
    e => { candidate(e)[0].measurements.W0!.capture.evidence!.bytes++; },
    e => { candidate(e)[0].measurements.W1!.http.serial.memberResults[0].problems.push('W1 Channel description is not 250 Unicode scalars'); },
  ];
  for (const mutate of mutations) {
    const e = evidence();
    mutate(e);
    assert.equal(judge(e).verdict, 'INVALID');
  }
});

test('HTTP Member set and order must match in every arm, pair and level', () => {
  const e = evidence();
  assert.equal(judge(e).verdict, 'PASS');
  const arm = candidate(e)[2];
  arm.fixture.memberIds[15] = 'replacement';
  assert.match(judge(e).invalid.join('\n'), /Pair 3 candidate fixture HTTP Member order or set/);
  arm.fixture.memberIds[15] = memberIds[15];
  arm.measurements.W1!.http.levels[3].memberResults.reverse();
  assert.match(judge(e).invalid.join('\n'), /Pair 3 W1 HTTP 16 clients Member order or set/);
});

test('W0 decoded body delta is checked against the same Member in base', () => {
  const e = evidence();
  assert.equal(judge(e).verdict, 'PASS');
  const otherMember = candidate(e)[0].measurements.W0!.http.levels[3].memberResults[15];
  otherMember.bodies[0].bytes++;
  const result = judge(e);
  assert.equal(result.verdict, 'INVALID');
  assert.ok(result.invalid.some(reason => reason.includes(otherMember.memberId + ' W0 body must equal base + 19 bytes')));
});

test('an HTTP Member without samples or successful body evidence makes the run INVALID', () => {
  const e = evidence();
  const otherMember = candidate(e)[0].measurements.W1!.http.levels[3].memberResults[15];
  otherMember.bodies = [];
  assert.match(judge(e).invalid.join('\n'), /16 clients Member .* missing successful response body evidence/);
  otherMember.successes = 0;
  candidate(e)[0].measurements.W1!.http.levels[3].failures = otherMember.sampleCount;
  assert.equal(judge(e).verdict, 'FAIL');
  otherMember.sampleCount = 0;
  assert.match(judge(e).invalid.join('\n'), /16 clients Member .* has no samples/);
});

test('candidate HTTP errors and timeouts fail, and any base HTTP error makes the run invalid', () => {
  const e = evidence();
  candidate(e)[0].measurements.W0!.http.serial.failures = 1;
  assert.equal(judge(e).verdict, 'FAIL');
  candidate(e)[0].measurements.W0!.capture.sample = [null, 10_000, null, 'timeout'];
  assert.equal(judge(e).verdict, 'FAIL');
  baseline(e)[0].measurements.base!.http.levels[2].failures = 1;
  assert.equal(judge(e).verdict, 'INVALID');
});

test('smoke and rehearsal have no verdict', () => {
  const e = evidence();
  assert.equal(judge({ ...e, mode: 'smoke' }).verdict, 'NOT EVIDENCE');
  assert.equal(judge({ ...e, mode: 'rehearsal', pairs: e.pairs.slice(0, 1) }).verdict, 'NOT EVIDENCE');
});
