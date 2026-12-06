import { config, type Surface } from './config.ts';

type Interval = { readonly startMs: number; readonly endMs: number | null };
type Maintenance = Interval & (
  | { readonly kind: 'checkpoint' | 'skipped-checkpoint' }
  | { readonly kind: 'autovacuum' | 'autoanalyze'; readonly relation: string }
);

type MaintenanceSnapshot = { atMs?: number; activeMaintenance?: readonly Maintenance[] };

export function judgeBracketMaintenance(surface: Surface, logs: readonly Maintenance[] | null,
  before?: MaintenanceSnapshot, after?: MaintenanceSnapshot,
) {
  const bounds = { startMs: before?.atMs ?? NaN, endMs: after?.atMs ?? NaN };
  return judgeMaintenance(surface, bounds,
    logs && Array.isArray(before?.activeMaintenance) && Array.isArray(after?.activeMaintenance)
      ? [...logs, ...before.activeMaintenance, ...after.activeMaintenance] : null);
}

export function judgeMaintenance(
  surface: Surface, block: { readonly startMs: number; readonly endMs: number }, logs: readonly Maintenance[] | null,
) {
  if (logs === null || !Number.isFinite(block.startMs) || !Number.isFinite(block.endMs) || block.endMs < block.startMs) {
    return { status: 'INVALID' as const, reason: 'missing or invalid maintenance evidence' };
  }
  const targets: readonly string[] = config.replay.observer.targetRelations[surface];
  for (const entry of logs) {
    if (entry.kind === 'skipped-checkpoint' || ('relation' in entry && !targets.includes(entry.relation))) continue;
    const end = entry.endMs ?? Infinity;
    if (!Number.isFinite(entry.startMs) || (entry.endMs !== null && !Number.isFinite(end)) || end < entry.startMs) {
      return { status: 'INVALID' as const, reason: 'invalid maintenance interval' };
    }
    if (entry.startMs <= block.endMs && end >= block.startMs) {
      return { status: 'INVALID' as const, reason: `${entry.kind} overlaps timed block` };
    }
  }
  return { status: 'PASS' as const };
}
