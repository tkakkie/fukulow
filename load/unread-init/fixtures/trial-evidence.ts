import type { Arm } from '../paired-arms.ts';
import { accessChannelCount } from '../paired-rules.ts';
import type { Point } from '../model.ts';
import type { Trial } from '../paired-gates.ts';
import { timedRoleKeys } from '../runtime-role.ts';
import type { PointFrontierEvidence } from '../frontier-evidence.ts';

export function trialEvidence(): Pick<Trial, 'roles'> {
  const role = { user: 'fukulow_app', bypass: false, super: false, owns: 0, trackFunctions: 'none' };
  return { roles: Object.fromEntries(timedRoleKeys.map(name => [name, { ...role }])) };
}

export function pointFrontier(point: Point): PointFrontierEvidence {
  const evidence = (arm: Arm) => {
    const isD = arm === 'd';
    const snapshot = (bulk: number, perRow: number) => ({
      bulk: { exists: isD, calls: bulk }, perRow: { exists: true, calls: perRow },
    });
    const writer = { trackFunctions: 'pl', before: snapshot(0, 0), after: snapshot(isD ? accessChannelCount(point) : 0, isD ? 0 : 1) };
    return { writer: { ...writer, latencyMs: 125 }, multiWriter: structuredClone(writer) };
  };
  return { eager: evidence('eager'), d: evidence('d') };
}
