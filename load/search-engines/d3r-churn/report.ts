import { isDeepStrictEqual } from 'node:util';
import { fullySampled } from '../d3r/acceptance.ts';
import { termEvidence } from '../d3r/backfill.ts';
import { full, modelLabel, queries, sampleSeconds, stages, type Stage } from './design.ts';
import type { Consistency } from './fixture.ts';
import type { Identity } from './identity.ts';
import type { ModelPlan, runModel } from './model.ts';
import { validDispatches } from './model-schedule.ts';
import type { ModelKind, ModelTiming } from './model-timing.ts';
import { count, type Window } from './sampler.ts';
import type { ScopeIdentity } from './search-scope.ts';
import { consistencyStage, runStages, searchStage, snapshots, type RunStage } from './sequence.ts';
import type { SendEvidence } from './send.ts';
import type { Snapshot, SnapshotDiagnostics } from './snapshot.ts';
import type { WindowEvidence } from './windows.ts';
import type { SessionEvidence } from './session-evidence.ts';

export type Evidence = {
  initial?: Identity;
  final?: Identity;
  backfillVerified?: boolean;
  send?: SendEvidence;
  model?: ModelPlan & Awaited<ReturnType<typeof runModel>> & {plannedPerSecond: number | null};
  modelTiming?: ModelTiming;
  checks?: Partial<Record<'W1' | typeof modelLabel, Consistency>>;
  snapshots: Snapshot[];
  diagnostics?: Partial<Record<'W0' | 'W1', SnapshotDiagnostics>>;
  windows: Partial<Record<Window, WindowEvidence & {seconds?: number}>>;
  sqlGroups?: SessionEvidence;
  progress: Partial<Record<RunStage, 'RUNNING' | 'COMPLETE'>>;
  searchScopes?: Partial<Record<RunStage | 'Base fixture', ScopeIdentity>>;
  errors: string[];
};
export type Exit = {cleanupVerified: boolean; hostBusy: boolean | null; idle: boolean | null; interrupted: boolean};

const windowSeconds = {W1: full.sendSeconds, [modelLabel]: full.modelSeconds, 'W3 IDLE': full.idleSeconds} as const;
const completeWindow = (window: WindowEvidence | undefined, seconds: number) => {
  const length = seconds / sampleSeconds;
  return window?.samples.length === length + 1 && window.intervals.length === length &&
    window.samples.every((point, i) => point.second === i * sampleSeconds && count(point.startedMs) &&
      count(point.completedMs) && point.completedMs >= point.startedMs && (!i ||
        (point.startedMs > window.samples[i - 1].completedMs &&
          point.startedMs - window.samples[0].startedMs >= (i - 1) * sampleSeconds * 1000))) &&
    window.intervals.every(row => count(row.operations) && count(row.walBytes) &&
      (row.operations ? row.walBytesPerOperation === row.walBytes / row.operations : row.walBytesPerOperation === null));
};
const ids = queries.map(([id]) => id);

function completeSnapshot(snapshot: Snapshot | undefined, id: string, smoke: boolean) {
  if (!snapshot?.sample || !snapshot.physical || snapshot.id !== id) return false;
  const result = snapshot.search;
  if (!result) return false;
  if (smoke) return isDeepStrictEqual(result.untimedQueries, ids);
  return isDeepStrictEqual(result.latencies?.map(row => row.query), ids) &&
    result.latencies!.every(row => fullySampled(row) && 'p95' in row &&
      Number.isFinite(row.p95) && row.p95 >= 0) && isDeepStrictEqual(result.plans?.map(row => row.query), ids) &&
    result.plans!.every(row => typeof row.lookupExecuted === 'boolean' &&
      Array.isArray(row.lookupHeapFetches) && row.lookupHeapFetches.every(count));
}

const checked = (row: Consistency | undefined, messages: number) => termEvidence(row) &&
  count(row?.deletedTermRows) && count(row?.termRows) && row?.actualMessages === messages && row.checked === messages;

function operationTiming(seconds: ModelTiming['seconds'], kind: ModelKind) {
  let count = 0;
  let peakLatencyP95Ms: number | null = null, maxLatencyMs: number | null = null;
  let peakLatenessP95Ms: number | null = null, maxLatenessMs: number | null = null;
  for (const second of seconds) {
    const {count: operations, latencyMs, latenessMs} = second.operations[kind];
    count += operations;
    if (!latencyMs || !latenessMs) continue;
    peakLatencyP95Ms = Math.max(peakLatencyP95Ms ?? 0, latencyMs.p95);
    maxLatencyMs = Math.max(maxLatencyMs ?? 0, latencyMs.max);
    peakLatenessP95Ms = Math.max(peakLatenessP95Ms ?? 0, latenessMs.p95);
    maxLatenessMs = Math.max(maxLatenessMs ?? 0, latenessMs.max);
  }
  return {count, peakLatencyP95Ms, maxLatencyMs, peakLatenessP95Ms, maxLatenessMs};
}

function modelTimingReport(timing: ModelTiming) {
  const {sessions, observedMs, windowSeconds, seconds} = timing;
  const intervals = [];
  for (let fromSecond = 0; fromSecond < Math.ceil(observedMs / 1000); fromSecond += sampleSeconds) {
    const toSecond = Math.min(fromSecond + sampleSeconds, windowSeconds);
    const points = seconds.slice(fromSecond, toSecond);
    intervals.push({fromSecond, toSecond, saturatedMs: points.reduce((sum, second) => sum + second.saturatedMs, 0),
      operations: {Edit: operationTiming(points, 'Edit'), Delete: operationTiming(points, 'Delete')}});
  }
  return {label: `${modelLabel} DIAGNOSTIC`, sessions, observedMs, windowSeconds, intervals};
}

export function report(mode: Stage, rows: number, evidence: Evidence, exit: Exit) {
  const invalid = [...evidence.errors];
  if (!exit.cleanupVerified) invalid.push('Cleanup unverified');
  if (mode !== 'smoke' && exit.hostBusy !== true) invalid.push('HOST-BUSY was not held throughout');
  if (mode !== 'smoke' && exit.idle !== true) invalid.push('Host idle evidence missing or other work was running');
  if (exit.interrupted) invalid.push('Run interrupted');
  const ran = (stage: RunStage) => evidence.progress[stage] !== undefined;
  if (!evidence.initial || (ran('Final identity') && !evidence.final)) invalid.push('Missing run identity');
  else if (evidence.final && (!isDeepStrictEqual(evidence.initial, evidence.final) || evidence.initial.seed !== full.seed)) {
    invalid.push('Run identity mismatch');
  }
  if (!evidence.backfillVerified) invalid.push('Backfill verification missing or mismatched');
  const attemptedSnapshots = snapshots.filter(id => ran(searchStage(id)));
  if (evidence.snapshots.length !== attemptedSnapshots.length ||
      !attemptedSnapshots.every((id, index) => completeSnapshot(evidence.snapshots[index], id, mode === 'smoke'))) {
    invalid.push('Missing snapshot evidence');
  }
  const sends = evidence.send;
  if (ran('W1 Sends') && (!sends || !count(sends.accepted))) invalid.push('Missing W1 Send evidence');
  else if (sends && mode !== 'smoke' && sends.sustained !== true) invalid.push('W1 Send not sustained under S1');
  const messages = rows + (sends?.accepted ?? 0);
  const model = evidence.model;
  const edit = Math.floor(messages * full.editPercent / 100), remove = Math.floor(messages * full.deletePercent / 100);
  if (ran(modelLabel) && (!model || model.label !== modelLabel || model.population !== messages || model.seed !== full.seed ||
      !isDeepStrictEqual(model.planned, {edit, delete: remove, total: edit + remove}) ||
      !isDeepStrictEqual(model.achieved, model.planned))) invalid.push('Missing or incomplete W2 MODEL workload evidence');
  if (mode !== 'smoke' && ran(modelLabel) && (!model ||
      !validDispatches(model.dispatchUs, model.achieved.total, model.planned.total))) {
    invalid.push('Missing or invalid W2 MODEL dispatch rate evidence');
  }
  const w1 = evidence.checks?.W1;
  const w2 = evidence.checks?.[modelLabel];
  if ((ran(consistencyStage('W1')) && !checked(w1, messages)) ||
      (ran(consistencyStage(modelLabel)) && !checked(w2, messages))) invalid.push('Missing term consistency evidence');
  if (mode !== 'smoke') {
    for (const [label, seconds] of Object.entries(windowSeconds) as [Window, number][]) {
      if (ran(label === 'W1' ? 'W1 Sends' : label) && !completeWindow(evidence.windows[label], seconds)) {
        invalid.push(`Missing 5-minute evidence for ${label}`);
      }
    }
    for (const label of ['W3 VACUUM', 'W3 REINDEX'] as const) {
      const window = evidence.windows[label];
      if (ran(label) && (!window || typeof window.seconds !== 'number' || !Number.isFinite(window.seconds) || window.seconds < 0 ||
        !completeWindow(window, (window.samples.length - 1) * sampleSeconds) ||
        window.samples.length < 1 + Math.floor(window.seconds / sampleSeconds))) {
        invalid.push(`Missing 5-minute evidence for ${label}`);
      }
    }
  }
  const incomplete = runStages.find(stage => evidence.progress[stage] !== 'COMPLETE');
  if (incomplete && invalid.length === 0) invalid.push(`Phase A stopped at or before ${incomplete}`);
  const reason = evidence.errors[0] ?? (exit.interrupted ? 'Run interrupted' : invalid[0]);
  const execution = runStages.map(stage => {
    const status = evidence.progress[stage];
    if (status === 'COMPLETE') return {stage, status};
    return {stage, status: status === 'RUNNING' ? 'ABORTED' : 'NOT RUN', reason};
  });
  const w1Defect = checked(w1, messages) && w1?.equal === false;
  const modelInvalid = ran(modelLabel) &&
    ((checked(w2, messages) && w2?.equal === false) || invalid.some(reason => reason.includes(modelLabel)));
  return {
    label: stages[mode], status: invalid.length ? 'INVALID' : stages[mode], invalid,
    findings: [...(w1Defect ? ['W1 DEFECT: real Send term inconsistency'] : []),
      ...(modelInvalid ? ['W2 MODEL INVALID'] : [])],
    fixtureMessages: rows, realizedMessages: messages, cleanupVerified: exit.cleanupVerified,
    sampling: mode !== 'smoke', launcher: {hostBusy: exit.hostBusy, idle: exit.idle},
    snapshotted: evidence.snapshots.map(({id, sample, physical, search}) => ({id, sample,
      ...physical, p95Ms: search?.worstP95Ms, search})),
    execution, searchScopes: evidence.searchScopes,
    windows: evidence.windows, send: sends, model, consistency: evidence.checks,
    modelTimingDiagnostic: evidence.modelTiming && modelTimingReport(evidence.modelTiming),
  };
}

export function reportText(result: ReturnType<typeof report>, path: string) {
  const lines = [`Phase A ${result.status} (${path})`, ...result.findings,
    ...result.execution.filter(stage => stage.status !== 'COMPLETE')
      .map(({stage, status, reason}) => `${stage} ${status}: ${reason}`)];
  const timing = result.modelTimingDiagnostic;
  if (timing) {
    const ms = (value: number | null) => value?.toFixed(1) ?? 'n/a';
    lines.push('', `${timing.label} (${timing.sessions} sessions, ${ms(timing.observedMs / 1000)} of ${timing.windowSeconds} s observed)`);
    lines.push('Per-second timing is in evidence.json under modelTiming. Interval p95s are peaks of per-second p95s.');
    for (const {fromSecond, toSecond, saturatedMs, operations} of timing.intervals) {
      const kinds = Object.entries(operations).map(([kind, row]) =>
        `${kind} ${row.count} ops, latency p95/max ${ms(row.peakLatencyP95Ms)}/${ms(row.maxLatencyMs)} ms, ` +
        `lateness p95/max ${ms(row.peakLatenessP95Ms)}/${ms(row.maxLatenessMs)} ms`);
      lines.push(`${fromSecond}–${toSecond} s | all sessions busy ${ms(saturatedMs)} ms | ${kinds.join(' | ')}`);
    }
  }
  return lines.join('\n');
}
