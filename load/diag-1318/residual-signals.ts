import assert from 'node:assert/strict';
import { sets796 } from '../harness-core/frequency-layout.ts';
import { nearestRank } from '../harness-core/nearest-rank.ts';
import type { checkpointPhases } from './residual-log.ts';
import { comparison as limits, recording } from './residual-plan.ts';
import type { ResidualSample } from './residual-sampler.ts';

type Checkpoint = ReturnType<typeof checkpointPhases>[number];
export type Phase = 'write' | 'sync';

export function phaseAt(checkpoints: Checkpoint[], at: number): Phase | 'boundary' | false {
  const ckpt = checkpoints.find(row => row.start <= at && at < row.end);
  if (!ckpt) return false;
  if (at >= ckpt.writeStart && at < ckpt.writeEnd) return 'write';
  if (at >= ckpt.syncStart && at < ckpt.syncEnd) return 'sync';
  return 'boundary';
}

export function pressureDelta(a: ResidualSample, b: ResidualSample) {
  const elapsed = b.at - a.at;
  const perDevice = Object.entries(b.linux.devices).map(([id, d]) => {
    const before = a.linux.devices[id];
    assert.ok(before && before.name === d.name, 'block device changed');
    const ops = d.ops - before.ops, ms = d.ticksMs - before.ticksMs, queue = d.queueMs - before.queueMs;
    assert.ok(elapsed > 0 && ops >= 0 && ms >= 0 && queue >= 0, 'diskstats counter regressed');
    return {awaitMs: ops ? ms / ops : 0, queue: queue / elapsed};
  });
  const ioPsi = (b.linux.psi.io.some - a.linux.psi.io.some) / (elapsed * 10);
  assert.ok(ioPsi >= 0, 'I/O PSI counter regressed');
  return {awaitMs: Math.max(...perDevice.map(d => d.awaitMs)), queue: Math.max(...perDevice.map(d => d.queue)), ioPsi};
}

function throttled(a: ResidualSample, b: ResidualSample) {
  if ([b.linux.db.cpu.nr_throttled - a.linux.db.cpu.nr_throttled,
    b.linux.app.cpu.nr_throttled - a.linux.app.cpu.nr_throttled].some(n => n > 0)) return true;
  return sets796.server.some(core => {
    const before = a.linux.perCore[core], next = b.linux.perCore[core];
    return before && next && (
      (before.coreThrottles !== null && next.coreThrottles !== null && next.coreThrottles > before.coreThrottles) ||
      (before.packageThrottles !== null && next.packageThrottles !== null && next.packageThrottles > before.packageThrottles));
  });
}

export function vmExposure(a: ResidualSample['pg'], b: ResidualSample['pg'], relation: number) {
  const grew = b.vm.all_visible > a.vm.all_visible || b.vm.all_frozen > a.vm.all_frozen;
  const prior = a.vacuum.filter(row => row.relid === relation), workers = b.vacuum.filter(row => row.relid === relation);
  if (!workers.length && !prior.length && !grew) return false;
  return grew && workers.some(row => row.phase === 'scanning heap' &&
    prior.some(previous => previous.pid === row.pid && previous.phase === row.phase && previous.heap_blks_scanned < row.heap_blks_scanned))
    ? true : null;
}

export function signals(rows: ResidualSample[], start: number, checkpoints: Checkpoint[], relation: number) {
  const adjacent = rows.slice(1).flatMap((next, i) => {
    const prev = rows[i];
    return next.target - prev.target === recording.periodMs ? [{next, prev, ...pressureDelta(prev, next)}] : [];
  });
  const baseline = adjacent.filter(({prev, next}) => prev.at >= start - recording.baselineMs - recording.periodMs && next.at < start);
  assert.ok(baseline.length >= 50, 'insufficient adjacent pre-arrival readings');
  const p95 = (values: number[]) => nearestRank(values.toSorted((a, b) => a - b), 0.95)!;
  const awaitMs = Math.max(limits.deviceMs, limits.baselineMultiplier * p95(baseline.map(row => row.awaitMs)));
  const psi = Math.max(limits.ioPsiPercent, limits.baselineMultiplier * p95(baseline.map(row => row.ioPsi)));
  const runnable = p95(baseline.map(row => row.next.linux.runnable)) + limits.runnableGrowth;
  const measurements = adjacent.map(({prev, next, ...pressure}) => {
    const blockers = next.pg.activity.some(row => row.backend_type === 'client backend' && row.blockers.length > 0);
    return {...pressure, at: next.at, pgAt: next.pg.at, target: next.target,
      io: pressure.awaitMs >= awaitMs || pressure.ioPsi >= psi, cpu: throttled(prev, next) || next.linux.runnable >= runnable,
      vacuum: vmExposure(prev.pg, next.pg, relation), checkpoint: phaseAt(checkpoints, next.pg.at), queueing: blockers};
  });
  return {measurements, thresholds: {awaitMs, psi, runnable}};
}

export type Tick = ReturnType<typeof signals>['measurements'][number];
