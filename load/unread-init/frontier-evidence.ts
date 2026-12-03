import { arms, type Arm } from './paired-arms.ts';
import type { Database, Session } from './database.ts';
import type { Point } from './model.ts';
import { accessChannelCount } from './paired-rules.ts';

interface FunctionCounter {
  exists: boolean;
  calls: number;
}
interface FrontierSnapshot {
  bulk: FunctionCounter;
  perRow: FunctionCounter;
}
export interface FrontierEvidence {
  trackFunctions: string;
  before: FrontierSnapshot;
  after: FrontierSnapshot;
}

export type PointFrontierEvidence = Record<Arm, {
  writer: FrontierEvidence & { latencyMs: number };
  multiWriter: FrontierEvidence;
}>;

export function enableFrontierTracking(db: Database, clone: string) {
  db.sql(`ALTER DATABASE ${clone} SET track_functions = 'pl';`);
}

export async function frontierSnapshot(observer: Session): Promise<FrontierSnapshot> {
  // The writer flushes after COMMIT. Bound this to the access change in a
  // disposable database so seeding and the later sparse marks cannot count.
  return JSON.parse(await observer.query(`SELECT pg_stat_clear_snapshot();
SELECT jsonb_object_agg(f.kind, jsonb_build_object('exists',f.id IS NOT NULL,'calls',COALESCE(s.calls,0)))
FROM (VALUES ('bulk',to_regprocedure('public.insert_unread_baselines(uuid,uuid,uuid,bigint)')),
             ('perRow',to_regprocedure('public.unread_position_ordinals()'))) AS f(kind,id)
LEFT JOIN pg_stat_user_functions s ON s.funcid=f.id;`));
}

function requireFrontier(evidence: FrontierEvidence | undefined, arm: Arm, expectedCalls: number, writer: string) {
  if (!evidence?.before?.bulk || !evidence.after?.bulk || !evidence.before.perRow || !evidence.after.perRow) {
    throw new Error(`missing frontier path evidence: ${writer}`);
  }
  const { before, after } = evidence;
  const validCounter = ({ exists, calls }: FunctionCounter) => typeof exists === 'boolean'
    && Number.isSafeInteger(calls) && calls >= 0 && (exists || calls === 0);
  const bulk = after.bulk.calls - before.bulk.calls;
  const perRow = after.perRow.calls - before.perRow.calls;
  const isD = arm === 'd';
  if (evidence.trackFunctions !== 'pl' || ![before.bulk, after.bulk, before.perRow, after.perRow].every(validCounter)
      || before.bulk.exists !== isD || after.bulk.exists !== isD || !before.perRow.exists || !after.perRow.exists
      || bulk !== (isD ? expectedCalls : 0) || (isD ? perRow !== 0 : perRow <= 0)) {
    throw new Error(`invalid frontier path evidence: ${writer} ${JSON.stringify(evidence)}`);
  }
}

export function requirePointFrontier(point: Point, evidence: PointFrontierEvidence | undefined): asserts evidence is PointFrontierEvidence {
  const expectedCalls = accessChannelCount(point);
  for (const arm of arms) for (const writer of ['writer', 'multiWriter'] as const) {
    requireFrontier(evidence?.[arm]?.[writer], arm, expectedCalls,
      `${point.operation} ${point.topics}×${point.members} ${arm} ${writer}`);
  }
}
