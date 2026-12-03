import { percentile, type Point, type Sample } from './model.ts';
import type { ChannelSender } from './multi-channel.ts';
import type { Arm } from './paired-arms.ts';
import { accessChannelCount, channels, lookSchedule, pilotPairs, type Look } from './paired-rules.ts';
import type { PlanFlag } from './plans.ts';
import { readCells, type ReadSessionEvidence } from './reads.ts';
import { requirePointFrontier, type PointFrontierEvidence } from './frontier-evidence.ts';
import { requireRuntimeRole, timedRoleKeys, type RuntimeRole } from './runtime-role.ts';

export type Verdict = 'pass' | 'fail' | 'inconclusive';
export interface Decision { verdict: Verdict; reason: string }
export const pass = (reason: string): Decision => ({ verdict: 'pass', reason });
export const fail = (reason: string): Decision => ({ verdict: 'fail', reason });
export const inconclusive = (reason: string): Decision => ({ verdict: 'inconclusive', reason });

type Pair = [eager: number, candidate: number];
const median = (values: number[]) => {
  const ranks = [...values].sort((a, b) => a - b);
  const mid = Math.floor(ranks.length / 2);
  return ranks.length % 2 ? ranks[mid] : (ranks[mid - 1] + ranks[mid]) / 2;
};

// Invert the exact one-sided sign test at the allocated alpha for this look.
export function medianBounds(differences: number[], alpha: number) {
  const sorted = [...differences].sort((a, b) => a - b);
  let term = 2 ** -sorted.length, tail = 0, rank = -1;
  for (let i = 0; i < sorted.length && tail + term <= alpha; i++) {
    rank = i;
    tail += term;
    term *= (sorted.length - i) / (i + 1);
  }
  return rank < 0 ? null : { lower: sorted[rank], upper: sorted[sorted.length - 1 - rank], coverage: 1 - tail };
}

function distribution(pairs: Pair[], alpha: number) {
  const describe = (values: number[]) => ({ median: median(values), p95: percentile(values, 0.95) });
  const deltas = pairs.map(([eager, d]) => d - eager);
  return { eager: describe(pairs.map(([eager]) => eager)), d: describe(pairs.map(([, d]) => d)),
    pairedDelta: describe(deltas), bounds: medianBounds(deltas, alpha), deltas };
}

function validPairs(pairs: Pair[]): boolean {
  return pairs.length > 0 && pairs.every(pair => pair.every(Number.isFinite));
}

const tooFewPairs = (alpha: number) =>
  inconclusive(`too few independent clone pairs (need ${Math.ceil(-Math.log2(alpha))} at alpha ${alpha})`);

export function readGate(pairs: Pair[], alpha: number): Decision {
  if (!validPairs(pairs)) return inconclusive('missing or invalid read pairs');
  const { eager, bounds } = distribution(pairs, alpha);
  if (!bounds) return tooFewPairs(alpha);
  if (bounds.lower > 0) return fail('reproducible slowdown');
  return bounds.upper < Math.max(0.05 * eager.median, 0.1)
    ? pass('upper bound within uncertainty allowance')
    : inconclusive('unstable or insufficient precision at the uncertainty allowance');
}

export function writeGate(pairs: Pair[], alpha: number, reduction = 0): Decision {
  if (!validPairs(pairs) || (reduction > 0 && pairs.some(([eager]) => eager <= 0))) {
    return inconclusive('missing or invalid write pairs');
  }
  const shifted = pairs.map(([eager, d]) => d - (1 - reduction) * eager);
  const bounds = medianBounds(shifted, alpha);
  if (!bounds) return tooFewPairs(alpha);
  if (bounds.lower > 0) return fail(reduction ? 'reproducibly misses the reduction floor' : 'reproducible increase');
  if (bounds.upper > 0) return inconclusive(reduction
    ? 'upper bound does not establish the reduction floor'
    : 'upper bound allows an increase');
  const floorMet = reduction === 0 || median(pairs.map(([, d]) => d)) <= (1 - reduction) * median(pairs.map(([eager]) => eager));
  return floorMet
    ? pass(reduction ? '30% reduction floor met' : 'no increase within the bound')
    : inconclusive('arm medians do not meet the reduction floor');
}

export function combined(decisions: Decision[]): Verdict {
  if (decisions.some(d => d.verdict === 'fail')) return 'fail';
  return decisions.length && decisions.every(d => d.verdict === 'pass') ? 'pass' : 'inconclusive';
}

export interface Trial extends Sample {
  variant: Arm;
  insertedRows: number;
  writerWal: { bytes: number; fpi: number; records: number };
  holdMs: { lower: number; upper: number };
  multiChannelSenders: ChannelSender[];
  flags: Record<string, PlanFlag[]>;
  readSession: ReadSessionEvidence;
  roles: Record<string, RuntimeRole>;
}
export interface TrialPair {
  repeat: number;
  eager: Trial;
  d: Trial;
  oracleDifferences: string[];
}

export const separateTransactionRace = {
  ...inconclusive('requires Rust integration test evidence'),
  test: 'server/src/messages/tests/unread/frontier/races.rs::revoke_regrant_fences_lifetimes',
};

export function evaluateRun(points: { verdict: Verdict; point: Point }[]): Verdict {
  return combined([...points.map(({ point, verdict }) => ({ verdict, reason: point.operation })), separateTransactionRace]);
}

export function splitSenderWaits(point: Point, samples: ChannelSender[]) {
  if (!Array.isArray(samples)) throw new Error('missing multi-Channel sender samples');
  const affected = samples.filter(s => s.acquisitionIndex !== null).map(s => s.addedWaitMs);
  const controls = samples.filter(s => s.acquisitionIndex === null).map(s => s.addedWaitMs);
  if (samples.length !== channels || affected.length !== accessChannelCount(point)
      || samples.some(s => !Number.isFinite(s.addedWaitMs))) throw new Error('missing or invalid multi-Channel sender samples');
  return { affected, controls };
}

export function validatePointEvidence(point: Point, pairs: TrialPair[], look: Look | null) {
  if (pairs.length !== (look?.cumulativePairs ?? pilotPairs)
      || pairs.some(({ repeat, eager, d }, i) => repeat !== i || eager.repeat !== repeat || d.repeat !== repeat
      || eager.variant !== 'eager' || d.variant !== 'd'
      || [eager, d].some(t => t.operation !== point.operation || t.topics !== point.topics || t.members !== point.members))) {
    throw new Error('point trials must match the scheduled pairs');
  }
  return pairs.flatMap(({ eager, d, repeat }) => [eager, d].map(({ variant, roles }) => {
    const trial = `${point.operation} ${point.topics}×${point.members} repeat ${repeat + 1} ${variant}`;
    for (const key of timedRoleKeys) requireRuntimeRole(roles?.[key], `${trial} ${key}`);
    return { repeat, variant, roles };
  }));
}

export function evaluatePoint(point: Point, pairs: TrialPair[], look: Look | null, readRepetitions: number,
    frontierEvidence: PointFrontierEvidence | undefined) {
  const trialEvidence = validatePointEvidence(point, pairs, look);
  requirePointFrontier(point, frontierEvidence);
  const runtimeRole = pass('every timed workload session used the restricted app role with track_functions=none');
  const frontierPath = pass('both writers used the expected ordinal initialization path in separate evidence clones');
  const alpha = look?.alpha ?? lookSchedule[0].alpha;
  const describe = (data: Pair[]) => distribution(data, alpha);
  const values = (pick: (trial: Trial) => number) => pairs.map(({ eager, d }): Pair => [pick(eager), pick(d)]);
  const reduction = point.operation === 'public' && point.topics === 10_000 && point.members === 1_000 ? 0.3 : 0;
  const diagnostic = (gate: Decision) => look === null && gate.verdict !== 'fail' ? inconclusive('diagnostic pilot') : gate;
  const write = (pick: (trial: Trial) => number, floor: number) => {
    const data = values(pick);
    return { ...describe(data), thresholdBounds: medianBounds(data.map(([e, d]) => d - (1 - floor) * e), alpha),
      gate: diagnostic(writeGate(data, alpha, floor)) };
  };
  const latency = write(t => t.latencyMs, reduction);
  const eagerTrackingDiagnostic = {
    evidencePlMs: frontierEvidence.eager.writer.latencyMs,
    timedNoneMedianMs: latency.eager.median,
  };
  const sender = write(t => t.senderMs - t.senderBaselineMs, reduction);
  const senderGroups = pairs.map(({ eager, d }) => [eager, d].map(t => splitSenderWaits(point, t.multiChannelSenders)));
  const multiChannelGroup = (group: 'affected' | 'controls') => {
    const values = (stat: (waits: number[]) => number) =>
      senderGroups.map(([e, d]): Pair => [stat(e[group]), stat(d[group])]);
    const maxima = values(waits => Math.max(...waits));
    return { max: describe(maxima), median: describe(values(median)), gate: diagnostic(writeGate(maxima, alpha)) };
  };
  const multiChannel = { affected: multiChannelGroup('affected'),
    controls: accessChannelCount(point) < channels ? multiChannelGroup('controls') : null };
  const walBytes = write(t => t.writerWal.bytes, 0);
  const reads = readCells.map(cell => {
    const samples = (t: Trial) => {
      const matched = t.reads.filter(r => `${r.stage}/${r.query}/${r.mode}` === cell).map(r => r.ms);
      if (matched.length !== readRepetitions || matched.some(ms => !Number.isFinite(ms) || ms < 0)) {
        throw new Error(`missing or invalid timed samples for ${cell}`);
      }
      return matched;
    };
    const medians = values(t => median(samples(t)));
    const tails = values(t => percentile(samples(t), 0.95));
    const flags = pairs.flatMap(({ eager, d, repeat }) => ([eager, d] as const).flatMap(t =>
      (t.flags[cell] ?? []).map(flag => ({ ...flag, arm: t.variant, repeat }))));
    const medianGate = diagnostic(readGate(medians, alpha));
    const p95Gate = readRepetitions >= 21 ? diagnostic(readGate(tails, alpha)) : inconclusive('too few timed samples per clone');
    const plansGate = flags.some(f => f.kind !== 'temp-io') ? fail('plan references messages in counts or exceeds the rescan allowance')
      : flags.length ? inconclusive('temp I/O requires plan review') : pass('no plan flags');
    return { cell, median: describe(medians), p95: describe(tails), medianGate, p95Gate, plansGate, flags,
      verdict: combined([medianGate, p95Gate, plansGate]) };
  });
  const mismatches = pairs.flatMap(pair => pair.oracleDifferences.map(section => ({ repeat: pair.repeat, section })));
  const correctness = mismatches.length ? fail('normalized SQL oracle differs') : pass('all paired SQL oracles match');
  const holdDeltaLower = pairs.map(({ eager, d }): Pair => [eager.holdMs.upper, d.holdMs.lower]);
  const holdDeltaUpper = pairs.map(({ eager, d }): Pair => [eager.holdMs.lower, d.holdMs.upper]);
  const lowerGate = writeGate(holdDeltaLower, alpha);
  const upperGate = writeGate(holdDeltaUpper, alpha);
  const hold = {
    lower: describe(values(t => t.holdMs.lower)), upper: describe(values(t => t.holdMs.upper)),
    pairedDeltaLower: describe(holdDeltaLower), pairedDeltaUpper: describe(holdDeltaUpper),
    gate: diagnostic(lowerGate.verdict === 'fail' ? lowerGate
      : upperGate.verdict === 'fail' ? inconclusive('upper bound allows an increase') : upperGate),
  };
  const readSessions = pairs.flatMap(({ repeat, eager, d }) => [eager, d].map(({ variant, readSession }) =>
    ({ repeat, variant, ...readSession })));
  const multiChannelGates = [multiChannel.affected.gate, ...(multiChannel.controls ? [multiChannel.controls.gate] : [])];
  return { point, look, reduction, latency, sender, hold, multiChannel, walBytes, walFpi: describe(values(t => t.writerWal.fpi)),
    rowWrites: describe(values(t => t.rows)), insertedRows: describe(values(t => t.insertedRows)),
    reads, readSessions, trialEvidence, frontierEvidence, eagerTrackingDiagnostic, runtimeRole, frontierPath, correctness, mismatches,
    verdict: combined([latency.gate, sender.gate, hold.gate, ...multiChannelGates, walBytes.gate, runtimeRole, frontierPath, correctness,
      ...reads.map(r => ({ verdict: r.verdict, reason: r.cell }))]) };
}
