import { boundaryToleranceMs } from './plan.ts';
import type { Boundaries } from './window.ts';

type Sample = { db: { at: number }; cpu: { at: number } };
type ServerEdge = { target_ns: number; read_ns: number };
type Stage = 'start' | 'end' | 'drain';

export function boundaryEvidence(window: Pick<Boundaries, 'start' | 'end'>,
  samples: { start: Sample; end: Sample }, server: Partial<Record<Stage, ServerEdge>> = {}) {
  const reasons: string[] = [];
  function offset(name: string, actual: number, target: number, unitsPerMs: number, minimumMs: number) {
    const ms = [actual, target].every(Number.isFinite) ? (actual - target) / unitsPerMs : NaN;
    if (!Number.isFinite(ms)) {
      reasons.push(`${name} boundary offset is non-finite (${ms} ms)`);
      return null;
    }
    if (ms < minimumMs || ms > boundaryToleranceMs)
      reasons.push(`${name} boundary offset ${ms} ms is outside [${minimumMs}, ${boundaryToleranceMs}] ms`);
    return ms;
  }

  // Check DB offsets in both directions to catch clock skew between PostgreSQL and the harness.
  const db = {
    start: offset('DB start', samples.start.db.at, window.start, 1, -boundaryToleranceMs),
    end: offset('DB end', samples.end.db.at, window.end, 1, -boundaryToleranceMs),
  };
  const cpu = {
    start: offset('CPU start', samples.start.cpu.at, window.start, 1, 0),
    end: offset('CPU end', samples.end.cpu.at, window.end, 1, 0),
  };
  const serverOffsets: Partial<Record<Stage, number | null>> = {};
  for (const stage of ['start', 'end', 'drain'] as const) {
    const edge = server[stage];
    // read_ns follows the gauge read, so the offset is an upper bound on lateness.
    if (edge) serverOffsets[stage] = offset(`Server ${stage}`, edge.read_ns, edge.target_ns, 1e6, 0);
  }
  return { offsetsMs: { db, cpu, server: serverOffsets }, reasons };
}
