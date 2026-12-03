import { setTimeout as delay } from 'node:timers/promises';
import type { Sql } from '../d3r/engine.ts';
import { modelSessions, pace, slotMs, type Operation } from './pacing.ts';
import { walLsnDelta, type Reading, type Sample } from './sampling.ts';
import type { PhaseId, Target } from './targets.ts';
import { vacuumSession, type ManualVacuum } from './vacuum.ts';

export const quietMs = 10_000;
const sampleMs = 5_000;
export type Phase = {
  id: PhaseId; planned: number; plannedEdits: number; elapsedMs?: number; planMs: number;
  targets: Target[]; samples: Sample[]; operations: Operation[]; vacuum?: ManualVacuum; completed?: boolean;
};

export function phasePlan(id: PhaseId, targets: Target[]): Phase {
  return {id, targets, planned: targets.length, plannedEdits: targets.filter(target => target.kind === 'Edit').length,
    planMs: targets.length * slotMs, samples: [], operations: []};
}

async function periodic(start: number, tick: () => Promise<void>, signal: AbortSignal) {
  for (let time = sampleMs; !signal.aborted; time += sampleMs) {
    await delay(Math.max(0, start + time - performance.now()), undefined, {signal});
    await tick();
  }
}

async function measure(container: string, read: () => Promise<Reading>, phase: Phase, bodies: string[],
  stop: AbortController, runVacuum?: (start: number) => Promise<ManualVacuum>) {
  const timer = new AbortController();
  let start = 0;
  let baseline: Reading;
  let pending = Promise.resolve();
  let sampling: Promise<void> | undefined;
  let vacuum: Promise<void> | undefined;
  const sample = (boundary: Sample['boundary']) => {
    pending = pending.then(async () => {
      const reading = await read();
      phase.samples.push({...reading, boundary, elapsedMs: performance.now() - start, walLsnBytes: walLsnDelta(baseline, reading)});
    });
    return pending;
  };
  try {
    await modelSessions(container, phase.id, async connections => {
      baseline = await read();
      start = performance.now();
      phase.samples.push({...baseline, boundary: 'before', elapsedMs: 0, walLsnBytes: 0});
      vacuum = runVacuum?.(start).then(result => { phase.vacuum = result; }).catch(error => stop.abort(error));
      sampling = periodic(start, () => sample('periodic'), timer.signal).catch(error => {
        if (error?.name !== 'AbortError' || !timer.signal.aborted) stop.abort(error);
      });
      await pace(connections, phase.targets, bodies, start, stop, phase.operations);
      phase.elapsedMs = performance.now() - start;
    });
    stop.signal.throwIfAborted();
    // Closing the app sessions flushes their pending WAL and table statistics.
    if (vacuum && !phase.vacuum) await sample('opsEnd');
    await vacuum;
    timer.abort();
    await sampling;
    stop.signal.throwIfAborted();
    return start;
  } catch (error) {
    stop.abort(error);
    throw stop.signal.reason;
  } finally {
    timer.abort();
    await Promise.allSettled([sampling, vacuum]);
    phase.operations.sort((a, b) => a.index - b.index);
  }
}

export async function runPhase(container: string, sql: Sql, read: () => Promise<Reading>, phase: Phase, bodies: string[]) {
  if (phase.id !== 'E2') {
    await sql('CHECKPOINT;');
    await delay(quietMs);
  }
  const stop = new AbortController();
  const start = phase.id === 'M2'
    ? await vacuumSession(container, stop.signal, run => measure(container, read, phase, bodies, stop, run))
    : await measure(container, read, phase, bodies, stop);
  const after = await read();
  phase.samples.push({...after, boundary: 'after', elapsedMs: performance.now() - start,
    walLsnBytes: walLsnDelta(phase.samples[0], after)});
  phase.completed = true;
}
