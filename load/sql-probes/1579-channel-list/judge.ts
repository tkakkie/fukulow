import { compareBody, type BodyEvidence, type Variant } from './body.ts';
import { clients, order, workload, type Mode } from './options.ts';
import { is2xx, type HttpResult, type Sample } from './http-samples.ts';
import { selectMembers } from './members.ts';
import type { Latency } from './stats.ts';

type Bench = { clients: number; seconds: number; transactions: number; tps: number; latency: { median: number; p95: number; p99: number } };
type Sql = { serial: { plainSamples: number[]; plain: Latency; explainSamples: number[]; explain: Latency; execution: Latency }; levels: Bench[] };
export type Measurement = {
  sql: Sql;
  http: { serial: HttpResult; levels: HttpResult[] };
  capture: { sample: Sample; evidence: BodyEvidence | null };
  roleChecked: boolean;
};
export type Arm = {
  kind: 'base' | 'candidate'; sha: string; imageId: string; revision: string; loadSha256: string;
  fixture: { channels: string[]; unreadTopics: number; members: number; member: string; memberIds: string[] };
  measurements: Partial<Record<Variant, Measurement>>;
};
export type Evidence = {
  mode: Mode; base: string; candidate: string; loadSha256?: string; pairs: Arm[][];
  errors: string[]; claimed: boolean; released: boolean; placement: boolean; frequency: boolean; cleaned: boolean;
};

export const finite = (n: number | null | undefined) => n != null && Number.isFinite(n) && n >= 0;
const positive = (n: number | null | undefined) => finite(n) && n! > 0;
export const validLatency = (value: Latency | null) =>
  value !== null && finite(value.p50) && finite(value.p95) && finite(value.p99);
export const expectedMembers = selectMembers(clients[3]).map(member => member.memberId);
export const sameMembers = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length && expected.every((id, i) => actual[i] === id);
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

export type MetricMeasurement<T = BodyEvidence> = {
  sql: { serial: { plain: Latency }; levels: Bench[] };
  http: { serial: HttpResult<T>; levels: HttpResult<T>[] };
};

export function inspectWindows(m: MetricMeasurement<unknown>, variant: Variant, plan: ReturnType<typeof workload>, invalid: string[],
  allowMissingHttpLevelLatency?: (row: HttpResult<unknown>) => boolean) {
  const base = variant === 'base';
  if (base && !positive(m.sql.serial.plain.p50)) invalid.push('Base SQL serial timing cannot be used as a ratio denominator');
  const { levels } = m.sql;
  if (levels.length !== clients.length || clients.some((level, i) => {
    const row = levels[i];
    return !row || row.clients !== level || row.seconds !== plan.seconds || !Number.isSafeInteger(row.transactions) || row.transactions < 1 ||
      !(base ? positive(row.tps) && positive(row.latency.p95) : finite(row.tps) && finite(row.latency.p95)) ||
      !finite(row.latency.median) || !finite(row.latency.p99);
  })) invalid.push(variant + ' pgbench level or latency samples missing or unusable');

  const { serial: hs, levels: hl } = m.http;
  if (hs.sampleCount !== plan.httpSerial || hs.warmupCount !== plan.httpWarmups || !validLatency(hs.latency) ||
      (base && !positive(hs.latency?.p50))) invalid.push(variant + ' HTTP serial samples missing or unusable');
  if (hl.length !== clients.length || clients.some((level, i) => {
    const row = hl[i];
    return !row || row.clients !== level || row.duration !== plan.seconds || !Number.isSafeInteger(row.sampleCount) ||
      row.sampleCount < 1 || row.warmupCount !== 0 ||
      !(validLatency(row.latency) || (row.latency === null && allowMissingHttpLevelLatency?.(row))) ||
      !(base ? positive(row.tps) && positive(row.latency?.p95) : finite(row.tps));
  })) invalid.push(variant + ' HTTP level or latency samples missing or unusable');
}

function inspectMeasurement(m: Measurement, variant: Variant, plan: ReturnType<typeof workload>, invalid: string[], fails: string[]) {
  const before = invalid.length;
  const { serial } = m.sql;
  if (serial.plainSamples.length !== plan.sqlPairs || serial.explainSamples.length !== plan.sqlPairs ||
      ![...serial.plainSamples, ...serial.explainSamples].every(finite) ||
      ![serial.plain, serial.explain, serial.execution].every(validLatency))
    invalid.push(variant + ' SQL serial samples missing or unusable');
  inspectWindows(m, variant, plan, invalid);
  const base = variant === 'base', { serial: hs, levels: hl } = m.http;
  const comparable = invalid.length === before;
  if (!m.roleChecked) invalid.push(variant + ' role or RLS check failed');
  const badCapture = !is2xx(m.capture.sample[0]) || m.capture.sample[3];
  const windows = [hs, ...hl];
  if (badCapture || windows.some(row => row.failures > 0)) {
    (base ? invalid : fails).push(variant + ' has HTTP errors or timeouts');
  }
  if (variant === 'W1') for (const row of hl) {
    if (row.bad200 || (row.latency && (row.latency.p95 > 100 || row.latency.p99 > 250)))
      fails.push('W1 HTTP ' + row.clients + ' clients missed HTTP 200, p95 ≤ 100 ms or p99 ≤ 250 ms');
  }
  const bodies = new Map<string, BodyEvidence>();
  const reader = expectedMembers[0];
  if (m.capture.evidence) bodies.set(reader, m.capture.evidence);
  else if (!badCapture) invalid.push(variant + ' SQL capture is missing successful response body evidence');
  for (const [i, row] of windows.entries()) {
    const level = i === 0 ? 1 : clients[i - 1];
    const label = variant + ' HTTP ' + (i === 0 ? 'serial' : level + ' clients');
    if (!sameMembers(row.memberResults.map(member => member.memberId), expectedMembers.slice(0, level)))
      invalid.push(label + ' Member order or set differs from the fixture');
    for (const member of row.memberResults) {
      const context = label + ' Member ' + member.memberId;
      if (member.sampleCount < 1) invalid.push(context + ' has no samples');
      invalid.push(...member.problems.map(problem => context + ' ' + problem));
      if (member.successes && !member.bodies.length) invalid.push(context + ' is missing successful response body evidence');
      for (const body of member.bodies) {
        const first = bodies.get(member.memberId);
        if (!first) bodies.set(member.memberId, body);
        else if (body.bytes !== first.bytes || body.content !== first.content)
          invalid.push(context + ' successful response bodies differ within the arm');
      }
    }
  }
  return { bodies, comparable };
}

export function ratios(baseline: MetricMeasurement<unknown>, candidate: MetricMeasurement<unknown>) {
  return {
    serial: {
      httpP50: candidate.http.serial.latency!.p50 / baseline.http.serial.latency!.p50,
      sqlPlainP50: candidate.sql.serial.plain.p50 / baseline.sql.serial.plain.p50,
    },
    http: clients.map((level, i) => {
      const a = candidate.http.levels[i], b = baseline.http.levels[i];
      return { clients: level, tps: a.tps! / b.tps!, p95: a.latency!.p95 / b.latency!.p95, p99: a.latency!.p99 / b.latency!.p99 };
    }),
    pgbench: clients.map((level, i) => {
      const a = candidate.sql.levels[i], b = baseline.sql.levels[i];
      return { clients: level, tps: a.tps / b.tps, p95: a.latency.p95 / b.latency.p95, p99: a.latency.p99 / b.latency.p99 };
    }),
  };
}

export function inspectPair(pair: Arm[], expected: readonly string[], evidence: Evidence) {
  const invalid: string[] = [], fails: string[] = [];
  const plan = workload(evidence.mode);
  if (pair.length !== 2 || pair.some((arm, i) => arm.kind !== expected[i])) {
    return { invalid: ['Arm missing or out of order'], fails };
  }
  const bodies: Partial<Record<Variant, Map<string, BodyEvidence>>> = {};
  const measured: Partial<Record<Variant, Measurement>> = {};
  for (const arm of pair) {
    if (arm.sha !== evidence[arm.kind] || arm.revision !== arm.sha || !arm.imageId) invalid.push(arm.kind + ' image revision mismatch');
    if (!evidence.loadSha256 || arm.loadSha256 !== evidence.loadSha256) invalid.push(arm.kind + ' load/ differs from the pinned harness');
    if (arm.fixture.channels.length !== plan.channels || arm.fixture.unreadTopics !== plan.unreadTopics || arm.fixture.members !== plan.members)
      invalid.push(arm.kind + ' fixture shape mismatch');
    if (arm.fixture.member !== expectedMembers[0] || !sameMembers(arm.fixture.memberIds, expectedMembers))
      invalid.push(arm.kind + ' fixture HTTP Member order or set differs from the selected roster');
    const variants: Variant[] = arm.kind === 'base' ? ['base'] : ['W0', 'W1'];
    for (const variant of variants) {
      const result = arm.measurements[variant];
      if (!result) { invalid.push(variant + ' measurement missing'); continue; }
      const { bodies: memberBodies, comparable } = inspectMeasurement(result, variant, plan, invalid, fails);
      if (comparable) measured[variant] = result;
      bodies[variant] = memberBodies;
    }
  }
  for (const [member, baseBody] of bodies.base ?? []) for (const variant of ['W0', 'W1'] as const) {
    const body = bodies[variant]?.get(member);
    const problem = body && compareBody(baseBody, body, variant, plan.channels);
    if (problem) invalid.push(variant + ' HTTP Member ' + member + ' ' + problem);
  }
  const { base, W0, W1 } = measured;
  return { invalid, fails, ratios: base && W0 && W1 ? { W0: ratios(base, W0), W1: ratios(base, W1) } : undefined };
}

export function aggregate(pairs: ReturnType<typeof ratios>[]) {
  const lane = (name: 'http' | 'pgbench') => clients.map((level, i) => ({
    clients: level,
    tps: median(pairs.map(r => r[name][i].tps)),
    p95: median(pairs.map(r => r[name][i].p95)),
    p99: median(pairs.map(r => r[name][i].p99)),
  }));
  return {
    serial: { httpP50: median(pairs.map(r => r.serial.httpP50)), sqlPlainP50: median(pairs.map(r => r.serial.sqlPlainP50)) },
    http: lane('http'), pgbench: lane('pgbench'),
  };
}

export function runInvalid(evidence: Omit<Evidence, 'pairs'> & { pairs: unknown[][] }) {
  const invalid = [...evidence.errors];
  const expected = order(evidence.mode);
  if (evidence.pairs.length !== expected.length) invalid.push('Pair missing or unexpected');
  if (!evidence.cleaned) invalid.push('Containers left or cleanup unconfirmed');
  if (evidence.mode !== 'smoke') {
    if (!evidence.claimed || !evidence.released) invalid.push('HOST-BUSY claim or release missing');
    if (!evidence.placement) invalid.push('#796 placement check failed');
    if (!evidence.frequency) invalid.push('#796 frequency check failed');
  }
  return invalid;
}

export function judge(evidence: Evidence) {
  const invalid = runInvalid(evidence), fails: string[] = [];
  const expected = order(evidence.mode);
  const pairs = expected.map((arms, i) => {
    const result = inspectPair(evidence.pairs[i] ?? [], arms, evidence);
    invalid.push(...result.invalid.map(reason => 'Pair ' + (i + 1) + ' ' + reason));
    fails.push(...result.fails.map(reason => 'Pair ' + (i + 1) + ' ' + reason));
    return result.ratios;
  });
  const medians = pairs.every(Boolean) ? {
    W0: aggregate(pairs.map(pair => pair!.W0)), W1: aggregate(pairs.map(pair => pair!.W1)),
  } : null;
  if (evidence.mode !== 'formal') return { verdict: 'NOT EVIDENCE', invalid, fails, pairs, medians } as const;
  if (invalid.length || !medians) return { verdict: 'INVALID', invalid, fails, pairs, medians } as const;
  const { W0 } = medians;
  if (W0.serial.httpP50 > 1.05 || W0.serial.sqlPlainP50 > 1.05) fails.push('W0 serial median ratio exceeded 1.05');
  for (const lane of ['pgbench', 'http'] as const) for (const row of W0[lane]) {
    if (row.tps < 0.90 || row.p95 > 1.10) fails.push('W0 ' + lane + ' ' + row.clients + ' clients missed TPS ≥ 0.90 or p95 ≤ 1.10');
  }
  return { verdict: fails.length ? 'FAIL' : 'PASS', invalid, fails, pairs, medians } as const;
}
