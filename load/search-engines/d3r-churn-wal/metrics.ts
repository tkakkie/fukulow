import { percentile } from '../bench.ts';
import { full } from '../d3r-churn/design.ts';
import { autovacuumOverlap } from './autovacuum.ts';
import { slotMs, type Operation } from './pacing.ts';
import type { Phase } from './phase.ts';
import type { Sample } from './sampling.ts';

const ratio = (value: number | null, denominator: number) => value !== null && denominator > 0 ? value / denominator : null;
const sum = (xs: number[]) => xs.reduce((total, x) => total + x, 0);
const max = (xs: number[]) => xs.length ? Math.max(...xs) : null;

export function throughput(operations: Operation[], startMs: number, endMs: number) {
  if (endMs <= startMs) return null;
  const inside = (ms: number) => ms >= startMs && ms < endMs;
  const started = operations.filter(op => inside(op.startedMs));
  const completed = operations.filter(op => inside(op.completedMs)).length;
  const durationMs = endMs - startMs;
  const expectedStarts = Math.ceil(endMs / slotMs) - Math.ceil(startMs / slotMs);
  const backlogAtEnd = Math.ceil(endMs / slotMs) - operations.filter(op => op.startedMs < endMs).length;
  return {durationMs, expectedStarts, started: started.length, completed, opsPerSecond: completed * 1000 / durationMs,
    maxLagMs: max(started.map(op => op.lagMs)), backlogChange: expectedStarts - started.length, backlogAtEnd};
}

function checkpointers(before: Sample, after: Sample) {
  const reset = before.checkpointer.stats_reset !== after.checkpointer.stats_reset;
  const delta = (key: 'num_timed' | 'num_requested' | 'num_done' | 'buffers_written') =>
    reset ? null : after.checkpointer[key] - before.checkpointer[key];
  return {timed: delta('num_timed'), requested: delta('num_requested'), completed: delta('num_done'),
    buffersWritten: delta('buffers_written'), redoAdvanced: before.redoLsn !== after.redoLsn};
}

function walStats(before: Sample, after: Sample) {
  const reset = before.wal.stats_reset !== after.wal.stats_reset;
  const delta = (key: 'wal_fpi' | 'wal_records' | 'wal_bytes' | 'wal_buffers_full') => {
    const value = after.wal[key] - before.wal[key];
    return reset || value < 0 || !Number.isSafeInteger(value) ? null : value;
  };
  return {fpi: delta('wal_fpi'), records: delta('wal_records'), bytes: delta('wal_bytes'),
    buffersFull: delta('wal_buffers_full'), lsnBytes: after.walLsnBytes - before.walLsnBytes};
}

export function phaseMetrics(phase: Phase) {
  const before = phase.samples[0];
  const after = phase.samples.at(-1);
  if (!phase.completed || !before || !after || after.boundary !== 'after') return null;
  const opsEnd = phase.samples.find(s => s.boundary === 'opsEnd') ?? after;
  const opsSamples = phase.samples.slice(0, phase.samples.indexOf(opsEnd) + 1);
  const ops = phase.operations;
  const wal = walStats(before, opsEnd);
  const latencies = ops.map(op => op.latencyMs);
  const fpiBytesUpperBound = wal.fpi === null ? null : wal.fpi * before.blockSize;
  const vacuum = phase.vacuum;
  const split = vacuum ? Math.min(phase.planMs, vacuum.endedMs) : 0;
  return {
    operations: {planned: phase.planned, started: ops.length, completed: ops.length,
      edits: ops.filter(op => op.kind === 'Edit').length, deletes: ops.filter(op => op.kind === 'Delete').length,
      notStarted: phase.planned - ops.length, plannedPerSecond: full.rate,
      withinPlan: throughput(ops, 0, phase.planMs),
      drainedAfterPlan: ops.filter(op => op.completedMs >= phase.planMs).length,
      maxLagMs: max(ops.map(op => op.lagMs))},
    wal, walBytesPerOp: ratio(wal.lsnBytes, ops.length), walStatsBytesPerOp: ratio(wal.bytes, ops.length),
    fpiPerOp: ratio(wal.fpi, ops.length), recordsPerOp: ratio(wal.records, ops.length),
    fpiBytesUpperBound, fpiBytesShareUpperBound: ratio(fpiBytesUpperBound, wal.bytes ?? 0),
    termRowsDeletedPerOp: ratio(sum(ops.map(op => op.termRowsDeleted)), ops.length),
    termRowsInsertedPerOp: ratio(sum(ops.map(op => op.termRowsInserted)), ops.length),
    termRowsUnchangedPerOp: ratio(sum(ops.map(op => op.termRowsUnchanged)), ops.length),
    latencyMs: latencies.length ? {p50: percentile(latencies, .5), p95: percentile(latencies, .95),
      p99: percentile(latencies, .99), max: max(latencies)} : null,
    checkpoints: checkpointers(before, after),
    autovacuum: autovacuumOverlap(phase.samples, before, after),
    autovacuumDuringOps: opsEnd === after ? undefined : autovacuumOverlap(opsSamples, before, opsEnd),
    vacuum: vacuum ? {startedMs: vacuum.startedMs, endedMs: vacuum.endedMs, ownWal: vacuum.wal,
      whileRunning: throughput(ops, 0, split), afterEnded: throughput(ops, split, phase.planMs),
      tailClusterWalLsnBytes: opsEnd !== after ? walStats(opsEnd, after).lsnBytes : null} : undefined,
  };
}

type Metrics = ReturnType<typeof phaseMetrics>;
type Split = {value: number; reason?: never} | {value: null; reason: string};
export function firstTouch(e1?: Phase, e2?: Phase): Split {
  if (!e1?.completed || !e2?.completed) return {value: null, reason: 'E1 or E2 did not finish'};
  const samples = [...e1.samples, ...e2.samples];
  const first = samples[0];
  if (!first || samples.some(sample => {
    const checkpoints = checkpointers(first, sample);
    return checkpoints.timed !== 0 || checkpoints.requested !== 0 || checkpoints.completed !== 0 ||
      checkpoints.redoAdvanced || sample.checkpointerWait !== 'CheckpointerMain';
  })) return {value: null, reason: 'checkpoint activity detected or counters unavailable in E1/E2 or between them'};
  if (e1.operations.length !== e1.planned || e2.operations.length !== e2.planned ||
    e1.operations.length !== e2.operations.length) return {value: null, reason: 'E1 and E2 did not execute every paired target'};
  const firstFpi = phaseMetrics(e1)?.wal.fpi;
  const secondFpi = phaseMetrics(e2)?.wal.fpi;
  if (!firstFpi || secondFpi == null || samples.some(sample => sample.wal.stats_reset !== first.wal.stats_reset))
    return {value: null, reason: 'E1 FPI is zero or WAL counters are unavailable'};
  return {value: 1 - secondFpi / firstFpi};
}

function predictedMix(edit: Metrics, remove: Metrics, mix: Metrics, plannedEdits: number, planned: number) {
  if (edit?.walBytesPerOp == null || remove?.walBytesPerOp == null || mix?.walBytesPerOp == null ||
    mix.operations.edits === 0 || mix.operations.deletes === 0) return null;
  const predicted = (edit.walBytesPerOp * plannedEdits + remove.walBytesPerOp * (planned - plannedEdits)) / planned;
  return {predictedWalBytesPerOp: predicted, measuredWalBytesPerOp: mix.walBytesPerOp,
    measuredMinusPredicted: mix.walBytesPerOp - predicted};
}

export function derive(phases: Phase[]) {
  const byId = (id: Phase['id']) => phases.find(phase => phase.id === id);
  const [e1, e2, d1, m1] = [byId('E1'), byId('E2'), byId('D1'), byId('M1')];
  const edit = e1 ? phaseMetrics(e1) : null;
  const remove = d1 ? phaseMetrics(d1) : null;
  return {editWalBytesPerOp: edit?.walBytesPerOp ?? null, deleteWalBytesPerOp: remove?.walBytesPerOp ?? null,
    firstTouchFpiShare: firstTouch(e1, e2),
    mix: m1 ? predictedMix(edit, remove, phaseMetrics(m1), m1.plannedEdits, m1.planned) : null};
}
