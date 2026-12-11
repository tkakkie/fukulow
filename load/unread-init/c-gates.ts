import { planGate } from './c-plans.ts';
import { isDeepStrictEqual } from 'node:util';
import { cReadCells, readCases, readOracleSections, readStages } from './c-reads.ts';
import { requireReadSeries } from './c-read-validity.ts';
import { requireWriterWal } from './c-accounting.ts';
import { assertRoute, historicalPairs, useSnapshot, type CPoint } from './c-fixture.ts';
import { gcVisits } from './c-gc.ts';
import { lifecycleRoleKeys, type measureLifecycle } from './c-lifecycle.ts';
import { percentile } from './model.ts';
import { combined, fail, inconclusive, medianBounds, pass, readGate, splitSenderWaits, writeGate,
  type Decision } from './paired-gates.ts';
import { accessChannelCount, channels, fullReadRepetitions, lookSchedule, pilotPairs, type Look } from './paired-rules.ts';
import { requireRuntimeRole, timedRoleKeys } from './runtime-role.ts';
import type { PlanFlag } from './plans.ts';
import type { cTrial } from './c-trial.ts';
import type { MatchReview } from './c-match-review.ts';

export { planGate };

export type Arm = 'eager' | 'c';
type Trial = Awaited<ReturnType<typeof cTrial>>;
type Lifecycle = Awaited<ReturnType<typeof measureLifecycle>>;
export type TrialMetrics = Pick<Trial, 'roles' | 'state' | 'baselineState' | 'route' | 'holdMs' | 'writerWal' | 'accessRows'
  | 'senderBaselineMs' | 'multiChannelSenders'> & {
    latencyMs: number; senderMs: number; multiWriterWal: number;
    multiSwitches: unknown[];
    reads: Omit<Trial['reads'][number], 'plans'>[];
    lifecycle?: Pick<Lifecycle, 'state' | 'route' | 'roles' | 'issues' | 'totals'> & {
      markMs: number; markWal: number;
      probes: { reader: number; sender: number; marker: number; concurrent: boolean; flags: PlanFlag[] }[];
    };
};
export interface CPair {
  repeat: number;
  order: [Arm, Arm];
  eager: TrialMetrics;
  c: TrialMetrics;
  differences: string[];
  review: MatchReview;
}
type Pair = [number, number];

export const cOrder = (index: number, repeat: number): [Arm, Arm] =>
  (index + repeat) % 2 === 0 ? ['eager', 'c'] : ['c', 'eager'];
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
};

export function proportional(pairs: Pair[], alpha: number, reduction = 0) {
  const eager = median(pairs.map(pair => pair[0]));
  const candidate = median(pairs.map(pair => pair[1]));
  const percent = Math.round(reduction * 100);
  // Scale before subtracting so exact integral WAL or row thresholds remain inclusive.
  const shifted = (e: number, c: number) => (100 * c - (100 - percent) * e) / 100;
  const valid = pairs.length > 0 && pairs.every(([e, c]) => Number.isFinite(e) && Number.isFinite(c) && (!percent || e > 0));
  const thresholdBounds = valid ? medianBounds(pairs.map(([e, c]) => shifted(e, c)), alpha) : null;
  let gate = writeGate(pairs, alpha);
  if (percent) {
    gate = !thresholdBounds ? inconclusive('invalid write pairs or too few independent clone pairs')
      : thresholdBounds.lower > 0 ? fail('reproducibly misses the reduction floor')
      : thresholdBounds.upper <= 0 && shifted(eager, candidate) <= 0 ? pass(`${percent}% reduction floor met`)
      : inconclusive('paired upper bound or arm medians do not establish the reduction floor');
  }
  return { gate, alpha, reduction, eager, candidate, ratio: eager > 0 ? candidate / eager : null, pairs, thresholdBounds };
}

export function holdGate(lower: Pair[], upper: Pair[], alpha: number) {
  const low = proportional(lower, alpha);
  const high = proportional(upper, alpha);
  const gate = low.gate.verdict === 'fail' ? low.gate : high.gate.verdict === 'pass' ? high.gate
    : inconclusive('hold brackets allow an increase');
  return { lower: low, upper: high, gate };
}

export function floors(point: CPoint) {
  const large = point.operation === 'public' && point.topics === 10000 && point.members === 1000;
  const originalEligible = point.stratum === 'original' && point.operation === 'public' && point.members >= 100;
  return {
    latency: large && point.stratum === 'original' ? 0.30 : 0,
    rows: originalEligible ? (point.topics === 10 ? 0.85 : 0.95)
      : point.stratum === 'at-cutoff' && large ? 0.90 : null,
    wal: originalEligible ? (large ? 0.80 : point.topics === 10 ? 0.50 : 0.75) : null,
    lifecycleRows: point.lifecycle && point.stratum === 'original' ? 0.90 : null,
    lifecycleWal: point.lifecycle ? 0.80 : null,
  };
}

export function compareOracles(p: CPoint, a: Record<string, unknown>, b: Record<string, unknown>, review = true) {
  const expected = oracleKeys(p, review);
  const keys = new Set([...expected, ...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter(key => !Object.hasOwn(a, key) || !Object.hasOwn(b, key) || !isDeepStrictEqual(a[key], b[key]));
}

function oracleKeys(p: CPoint, review = true) {
  const sections = review ? readOracleSections(p) : ['parents', 'topic-positions', ...readCases(p, false).map(cell => cell.name)];
  const expected = readStages(p).flatMap(stage => sections.map(section => `${stage}/${section}`));
  if (p.lifecycle) expected.push('lifecycle');
  return expected;
}

export function requireOracles(p: CPoint, oracle: Record<string, unknown>) {
  const missing = oracleKeys(p).filter(key => !Object.hasOwn(oracle, key) || oracle[key] == null);
  if (missing.length) throw new Error(`missing oracle evidence: ${missing.join(', ')}`);
}

export function scorePoint(p: CPoint, index: number, pairs: CPair[], look: Look | null, repetitions: number, rehearsalPairs = pilotPairs) {
  if (pairs.length !== (look?.cumulativePairs ?? rehearsalPairs) ||
      [...pairs].some((pair, i) => !pair || pair.repeat !== i || !isDeepStrictEqual(pair.order, cOrder(index, i)))) {
    throw new Error('point trials do not match the frozen order or pair count');
  }
  if (pairs.some(pair => !Array.isArray(pair.differences) ||
      [...pair.differences].some(section => typeof section !== 'string' || !section.trim()))) {
    throw new Error('missing or invalid oracle differences evidence');
  }
  if (pairs.some(pair => !pair.review || ![pair.review.temp, pair.review.warnings, pair.review.missingProof]
    .every(items => Array.isArray(items) && [...items].every(item => typeof item === 'string' && item.trim())))) {
    throw new Error('missing matched plan or lock review');
  }
  const expectedProbes = Math.min(2, gcVisits(p.topics, historicalPairs(p)));
  for (const pair of pairs) for (const arm of ['eager', 'c'] as const) {
    const trial = pair[arm];
    if (!trial) throw new Error(`missing ${arm} trial`);
    requireWriterWal(trial.writerWal, arm);
    if (!trial.holdMs || ![trial.holdMs.lower, trial.holdMs.upper, trial.latencyMs, trial.senderMs, trial.senderBaselineMs,
      trial.multiWriterWal, trial.accessRows].every(n => Number.isFinite(n) && n >= 0) ||
      trial.holdMs.upper < trial.holdMs.lower || !Number.isSafeInteger(trial.accessRows) ||
      !Number.isSafeInteger(trial.multiWriterWal) || trial.multiWriterWal === 0) {
      throw new Error(`missing or invalid ${arm} writer/sender timing or accounting evidence`);
    }
    requireReadSeries(cReadCells(p), trial.reads, r => r.cell, r => r.sampleMs, repetitions);
    if (trial.reads.some(r => [...r.sampleMs].some(n => typeof n !== 'number') || !Array.isArray(r.flags))) {
      throw new Error('invalid sample values or missing plan flags');
    }
    for (const key of timedRoleKeys) requireRuntimeRole(trial.roles[key], `${arm} ${key}`);
    const expected = { fixture: Number(arm === 'c'), other: 0 };
    if (![trial.state, trial.baselineState, ...trial.multiSwitches].every(s => isDeepStrictEqual(s, expected))
        || trial.multiSwitches.length !== 2 || Boolean(trial.lifecycle) !== p.lifecycle) throw new Error('missing or invalid arm evidence');
    const enabled = arm === 'c';
    const expectedPath = useSnapshot(p, enabled) ? 'snapshot' : 'eager';
    assertRoute(p, enabled, trial.route);
    if (trial.route.expected !== expectedPath) throw new Error('unproven runtime route');
    if (trial.lifecycle) {
      if (!isDeepStrictEqual(trial.lifecycle.state, expected)) throw new Error('invalid lifecycle switch');
      for (const key of lifecycleRoleKeys) requireRuntimeRole(trial.lifecycle.roles[key], `${arm} ${key}`);
      assertRoute(p, enabled, trial.lifecycle.route);
      if (trial.lifecycle.route.expected !== expectedPath || trial.lifecycle.probes.length !== expectedProbes) {
        throw new Error('invalid lifecycle route or scheduled probe count');
      }
      requireWriterWal(trial.lifecycle.totals.writerWal, `${arm} lifecycle`);
      if (![trial.lifecycle.markMs, trial.lifecycle.markWal, trial.lifecycle.totals.rows].every(n => Number.isFinite(n) && n >= 0) ||
        trial.lifecycle.probes.some(probe => ![probe.reader, probe.sender, probe.marker].every(n => Number.isFinite(n) && n >= 0) ||
          typeof probe.concurrent !== 'boolean' || !Array.isArray(probe.flags))) throw new Error('missing or invalid lifecycle statistics');
    }
  }
  const alpha = look?.alpha ?? lookSchedule[0].alpha;
  const values = (fn: (t: TrialMetrics) => number): Pair[] => pairs.map(({ eager, c }) => [fn(eager), fn(c)]);
  const threshold = floors(p);
  const writes: Record<string, ReturnType<typeof proportional> | ReturnType<typeof holdGate>> = {
    'access-latency': proportional(values(t => t.latencyMs), alpha, threshold.latency),
    'sender-added-wait': proportional(values(t => t.senderMs - t.senderBaselineMs), alpha, threshold.latency),
    'access-writer-wal': proportional(values(t => t.writerWal.bytes), alpha),
    'multi-channel-writer-wal': proportional(values(t => t.multiWriterWal), alpha),
    '#135-hold': holdGate(pairs.map(({ eager, c }) => [eager.holdMs.upper, c.holdMs.lower]),
      pairs.map(({ eager, c }) => [eager.holdMs.lower, c.holdMs.upper]), alpha),
  };
  for (const group of ['affected', 'controls'] as const) {
    if (group === 'controls' && accessChannelCount(p) === channels) continue;
    writes[`multi-channel-${group}`] = proportional(values(t => Math.max(...splitSenderWaits(p, t.multiChannelSenders)[group])), alpha);
  }
  if (threshold.rows !== null) writes['access-row-floor'] = proportional(values(t => t.accessRows), alpha, threshold.rows);
  if (threshold.wal !== null) writes['access-wal-floor'] = proportional(values(t => t.writerWal.bytes), alpha, threshold.wal);
  const gcOverlap = pairs.every(({ eager, c }) => [eager, c].every(t => t.lifecycle?.probes.every(probe => probe.concurrent)));
  const requireOverlap = <T extends { gate: Decision }>(metric: T): T => gcOverlap ? metric
    : { ...metric, gate: inconclusive('GC overlap was not established for every scheduled probe') };
  const lifecycle = p.lifecycle ? {
    gc: technicalGate(pairs.flatMap(({ eager, c }) => [eager, c].flatMap(t => t.lifecycle!.issues))),
    plans: planGate(pairs.flatMap(({ eager, c }) => [eager, c].flatMap(t => t.lifecycle!.probes.flatMap(q => q.flags)))),
    overlap: gcOverlap ? pass('all scheduled probes overlapped the GC bracket') : inconclusive('missing GC overlap proof'),
  } : undefined;
  if (lifecycle) {
    writes['lifecycle-mark-latency'] = proportional(values(t => t.lifecycle!.markMs), alpha);
    writes['lifecycle-mark-wal'] = proportional(values(t => t.lifecycle!.markWal), alpha);
    writes['lifecycle-wal'] = proportional(values(t => t.lifecycle!.totals.writerWal.bytes), alpha, threshold.lifecycleWal!);
    if (threshold.lifecycleRows !== null) writes['lifecycle-rows'] = proportional(values(t => t.lifecycle!.totals.rows), alpha, threshold.lifecycleRows);
    for (const metric of ['sender', 'marker'] as const) {
      writes[`gc-overlap-${metric}`] = requireOverlap(proportional(values(t => Math.max(...t.lifecycle!.probes.map(q => q[metric]))), alpha));
    }
  }
  const read = (data: Pair[]) => ({ pairs: data, bounds: medianBounds(data.map(([e, c]) => c - e), alpha), gate: readGate(data, alpha) });
  const reads = cReadCells(p).map(cell => {
    const result = (trial: TrialMetrics) => {
      const found = trial.reads.filter(r => r.cell === cell);
      if (found.length !== 1 || found[0].sampleMs.length !== repetitions ||
          found[0].sampleMs.some(n => !Number.isFinite(n) || n < 0)) throw new Error(`missing or invalid bounded reads for ${cell}`);
      return found[0];
    };
    return { cell, median: read(values(t => median(result(t).sampleMs))),
      p95: read(values(t => percentile(result(t).sampleMs, 0.95))),
      plan: planGate(pairs.flatMap(({ eager, c }) => [eager, c].flatMap(t => result(t).flags))) };
  });
  const gcReader = lifecycle ? requireOverlap(read(values(t => Math.max(...t.lifecycle!.probes.map(probe => probe.reader))))) : undefined;
  const correctness = technicalGate(pairs.flatMap(pair => pair.differences));
  const reviewReasons = pairs.flatMap(({ review }) => [
    ...review.temp.map(cell => `temporary I/O requires review: ${cell}`),
    ...review.warnings.map(warning => `unresolved C-specific warning: ${warning}`),
    ...review.missingProof,
  ]);
  const evidence = reviewReasons.length ? inconclusive([...new Set(reviewReasons)].join('\n')) : pass('matched plan and lock review passed');
  const checks = [correctness, evidence, ...reads.map(r => r.plan), ...(lifecycle ? Object.values(lifecycle) : [])];
  const inference = [...Object.values(writes).map(w => w.gate), ...reads.flatMap(r => [r.median.gate, r.p95.gate]),
    ...(gcReader ? [gcReader.gate] : [])];
  if (look && repetitions !== fullReadRepetitions) throw new Error('formal reads require 21 samples per cell');
  const denominatorMissing = Object.values(writes).some(metric => 'reduction' in metric && metric.reduction > 0 &&
    metric.pairs.some(([eager]) => eager <= 0));
  return { point: p, look, correctness, evidence, writes, reads, lifecycle, gcReader,
    ...(denominatorMissing && { notEvaluated: 'nonpositive Eager denominator for a reduction gate' }),
    rehearsal: combined(checks),
    verdict: look ? combined([...checks, ...inference]) : inconclusive('rehearsal is outside inference').verdict,
    extendable: look !== null && look.index < lookSchedule.length && combined(checks) === 'pass'
      && !denominatorMissing && combined(inference) === 'inconclusive' };
}

export function technicalGate(issues: string[]): Decision {
  return issues.length ? fail(issues.join('; ')) : pass('all structural evidence checks passed');
}
