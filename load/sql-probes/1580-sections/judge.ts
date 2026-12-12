import { aggregate, expectedMembers, finite, inspectWindows, ratios, runInvalid, sameMembers, validLatency,
  type MetricMeasurement } from '../1579-channel-list/judge.ts';
import { is2xx, type Sample } from '../1579-channel-list/http-samples.ts';
import type { RunEvidence } from '../1579-channel-list/run.ts';
import type { Latency } from '../1579-channel-list/stats.ts';
import { compareLayout, type LayoutEvidence } from './body.ts';
import { fixtureChannelIds, type Variant } from './fixture.ts';
import { clients, order, workload } from './options.ts';

export type Measurement = MetricMeasurement<LayoutEvidence> & {
  sql: {
    serial: {
      plainSamples: number[];
      statements: { plainMs: number[]; explainMs: number[]; execution: Latency }[];
    };
    roleChecked: boolean;
  };
  capture?: { sample: Sample; evidence: LayoutEvidence | null };
};
export type Arm = {
  kind: 'base' | 'candidate'; sha: string; revision: string; imageId: string; loadSha256: string;
  fixture: { members: number; unreadTopics: number; channels: string[]; memberIds: string[]; member: string };
  measurements: Partial<Record<Variant, Measurement>>;
};
export type Evidence = RunEvidence<Arm>;

const fixtureIds = fixtureChannelIds().sort();
const variants = { base: ['base'], candidate: ['W0', 'W1'] } as const;

function inspectMeasurement(m: Measurement, variant: Variant, invalid: string[], fails: string[]) {
  const plan = workload(), base = variant === 'base';
  const { serial, roleChecked } = m.sql;
  const { serial: hs, levels } = m.http;
  const start = invalid.length;
  const serialCount = plan.sqlPairs;
  const complete = (samples: number[]) => samples.length === serialCount && samples.every(finite);
  if (!complete(serial.plainSamples) || !validLatency(serial.plain) || serial.statements.length !== (base ? 5 : 6) ||
    serial.statements.some(s => !complete(s.plainMs) || !complete(s.explainMs) || !validLatency(s.execution)))
    invalid.push(variant + ' SQL serial statement or transaction samples missing or unusable');
  // A W1 level with attempts but no HTTP 200s fails the status gate and has no latency to compare.
  inspectWindows(m, variant, plan, invalid, variant === 'W1' ? row => row.bad200 === row.sampleCount : undefined);

  if (!roleChecked) invalid.push(variant + ' role or RLS check failed');
  const windows = [hs, ...levels];
  if ((variant !== 'W1') !== Boolean(m.capture)) invalid.push(variant + ' capture missing or unexpected');
  const captureError = m.capture && (!is2xx(m.capture.sample[0]) || m.capture.sample[3]);
  if (captureError) invalid.push(variant + ' HTTP capture has a non-2xx response or transport failure');
  if (variant === 'W1') {
    for (const row of levels) if (row.bad200 !== 0) fails.push('W1 HTTP ' + row.clients + ' clients missed 100% HTTP 200');
  }

  const bodies = new Map<string, LayoutEvidence>();
  if (m.capture && !captureError) {
    if (m.capture.evidence) bodies.set(expectedMembers[0], m.capture.evidence);
    else invalid.push(variant + ' successful capture body missing');
  }
  for (const [i, row] of windows.entries()) {
    const level = i === 0 ? 1 : clients[i - 1];
    const label = variant + ' HTTP ' + (i === 0 ? 'serial' : level + ' clients');
    if ((variant !== 'W1' || i === 0) && row.failures !== 0)
      invalid.push(label + ' has a non-2xx response or transport failure');
    if (!sameMembers(row.memberResults.map(member => member.memberId), expectedMembers.slice(0, level)))
      invalid.push(label + ' Member order or set differs');
    if (row.memberResults.reduce((sum, member) => sum + member.sampleCount, 0) !== row.sampleCount)
      invalid.push(label + ' Member sample count differs from the window');
    for (const member of row.memberResults) {
      const context = label + ' Member ' + member.memberId;
      if (!Number.isSafeInteger(member.sampleCount) || member.sampleCount < 1) invalid.push(context + ' has no samples');
      invalid.push(...member.problems.map(problem => context + ' ' + problem));
      if (member.successes && !member.bodies.length) invalid.push(context + ' successful body sample missing');
      for (const body of member.bodies) {
        const first = bodies.get(member.memberId);
        if (!first) bodies.set(member.memberId, body);
        else if (body.content !== first.content || (variant !== 'W1' && body.raw !== first.raw)) invalid.push(context + ' body differs within the arm');
      }
    }
  }
  for (const member of expectedMembers) if (!bodies.has(member)) invalid.push(variant + ' body sample missing for Member ' + member);
  return { bodies, comparable: invalid.length === start && levels.every(row => row.latency !== null) };
}

export function inspectPair(pair: Arm[], expected: readonly string[], evidence: Evidence) {
  const invalid: string[] = [], fails: string[] = [];
  if (pair.length !== 2 || pair.some((arm, i) => arm.kind !== expected[i]))
    return { invalid: ['Arm missing or out of order'], fails };
  const plan = workload();
  const bodies: Partial<Record<Variant, Map<string, LayoutEvidence>>> = {};
  const measured: Partial<Record<Variant, Measurement>> = {};
  for (const arm of pair) {
    if (arm.sha !== evidence[arm.kind] || arm.revision !== arm.sha || !arm.imageId)
      invalid.push(arm.kind + ' image revision mismatch');
    if (!evidence.loadSha256 || arm.loadSha256 !== evidence.loadSha256)
      invalid.push(arm.kind + ' load/ differs from the pinned harness');
    if (!sameMembers([...arm.fixture.channels].sort(), fixtureIds) || arm.fixture.members !== plan.members ||
      arm.fixture.unreadTopics !== plan.unreadTopics)
      invalid.push(arm.kind + ' D-100 r1 fixture shape mismatch');
    if (arm.fixture.member !== expectedMembers[0] || !sameMembers(arm.fixture.memberIds, expectedMembers))
      invalid.push(arm.kind + ' fixture Member order or set differs');
    for (const variant of variants[arm.kind]) {
      const m = arm.measurements[variant];
      if (!m) {
        invalid.push(variant + ' measurement missing');
        continue;
      }
      const result = inspectMeasurement(m, variant, invalid, fails);
      if (result.comparable) measured[variant] = m;
      bodies[variant] = result.bodies;
    }
  }
  for (const [member, baseline] of bodies.base ?? []) {
    for (const variant of variants.candidate) {
      const candidate = bodies[variant]?.get(member);
      const problem = candidate && compareLayout(baseline, candidate, variant);
      if (problem) invalid.push(variant + ' Member ' + member + ' ' + problem);
    }
  }
  const { base, W0, W1 } = measured;
  return { invalid, fails, ratios: base && W0 && W1 ? { W0: ratios(base, W0), W1: ratios(base, W1) } : undefined };
}

export const limits = { w0Serial: 1.05, w0Tps: 0.90, w0P95: 1.10, w1Serial: 1.10, w1P95: 1.20 };

export function judge(evidence: Evidence) {
  const invalid = runInvalid(evidence), fails: string[] = [];
  const pairs = order(evidence.mode).map((sequence, i) => {
    const result = inspectPair(evidence.pairs[i] ?? [], sequence, evidence);
    invalid.push(...result.invalid.map(reason => 'Pair ' + (i + 1) + ' ' + reason));
    fails.push(...result.fails.map(reason => 'Pair ' + (i + 1) + ' ' + reason));
    return result.ratios;
  });
  const medians = pairs.every(Boolean) ? {
    W0: aggregate(pairs.map(pair => pair!.W0)), W1: aggregate(pairs.map(pair => pair!.W1)),
  } : null;
  if (evidence.mode !== 'formal') return { verdict: 'NOT EVIDENCE', invalid, fails, pairs, medians } as const;
  if (invalid.length || (!medians && !fails.length)) return { verdict: 'INVALID', invalid, fails, pairs, medians } as const;
  if (!medians) return { verdict: 'FAIL', invalid, fails, pairs, medians } as const;
  const { W0, W1 } = medians;
  if (W0.serial.httpP50 > limits.w0Serial) fails.push('W0 HTTP serial p50 ratio exceeds 1.05');
  if (W0.serial.sqlPlainP50 > limits.w0Serial) fails.push('W0 SQL serial transaction median ratio exceeds 1.05');
  for (const lane of ['pgbench', 'http'] as const) for (const row of W0[lane]) {
    if (row.tps < limits.w0Tps) fails.push(`W0 ${lane} ${row.clients} clients TPS ratio is below 0.90`);
    if (row.p95 > limits.w0P95) fails.push(`W0 ${lane} ${row.clients} clients p95 ratio exceeds 1.10`);
  }
  if (W1.serial.httpP50 > limits.w1Serial) fails.push('W1 HTTP serial p50 ratio exceeds 1.10');
  for (const row of W1.http) if (row.p95 > limits.w1P95) fails.push(`W1 HTTP ${row.clients} clients p95 ratio exceeds 1.20`);
  return { verdict: fails.length ? 'FAIL' : 'PASS', invalid, fails, pairs, medians } as const;
}
