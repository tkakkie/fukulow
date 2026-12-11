import { stopOnPlanFailure, type RecordFailure } from './c-fail-fast.ts';
import type { CControl } from './c-control.ts';
import { allTableStats, positionTables, rowDelta } from './c-accounting.ts';
import { proveInitializerOnClone, verifyAccessRows, verifyFrontier } from './c-evidence.ts';
import type { CPoint } from './c-fixture.ts';
import { collectReadTrial, type CReadSql } from './c-reads.ts';
import type { Session, Database } from './database.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { begin, org, sender } from './sql.ts';

export const plansPerCell = 3;
type RelationStats = Record<string, { relpages: number; reltuples: number }>;
const relationStatsSql = `SELECT json_object_agg(relname,json_build_object('relpages',relpages,'reltuples',reltuples))
FROM pg_class WHERE relnamespace='public'::regnamespace AND relname IN (${positionTables.map(t => `'${t}'`).join(',')});`;

export async function withPlanFixture<T>(db: Pick<Database, 'clone' | 'drop'>, trial: (name: string) => Promise<T>) {
  const name = 'c_plan_trial';
  db.clone(name, 'c_base');
  try {
    return await trial(name);
  } finally {
    db.drop(name);
  }
}

export async function seedPlanFixture(query: (sql: string) => string | Promise<string>, seed: string, enabled: boolean) {
  await query(seed);
  if (enabled) await query(`INSERT INTO public.unread_snapshot_enabled VALUES (${org});`);
}

export async function planTrial(db: Database, point: CPoint, seed: string, enabled: boolean,
    sql: CReadSql, topicFile: (stage: string) => string, check: () => void, control: CControl, fail: RecordFailure) {
  control.stage('plan-clone');
  return withPlanFixture(db, async name => {
    control.stage('plan-seed');
    await seedPlanFixture(sql => db.sql(sql, name), seed, enabled);
    const before = JSON.parse(db.sql(allTableStats, name));
    const path = await proveInitializerOnClone(db, name, point, enabled, control);
    const accessRows = rowDelta(before, JSON.parse(db.sql(allTableStats, name)));
    verifyAccessRows(point, enabled, accessRows);
    db.sql(`ALTER DATABASE ${name} RESET track_functions;`);
    const writer = db.open(name);
    const reader = db.open(name);
    try {
      const writerReader = await captureRuntimeRole(writer, 'writerReader');
      const baselineSnapshotReader = await captureRuntimeRole(reader, 'baselineSnapshotReader');
      if (await writer.query('SELECT count(*) FROM channels;') !== '0') throw new Error('RLS missing-context failure');
      await verifyFrontier(writer, point);
      // Preserve the post-access Message at frontier + 1 without a contention probe.
      await writer.query(`${begin}${sender} COMMIT;`);
      control.stage('plan-read-setup');
      const relations: Record<string, RelationStats> = {};
      const read = await collectReadTrial(db, name, writer, reader, point, sql, topicFile, {
        captures: plansPerCell, capture: cell => cell,
        onCapture: cell => stopOnPlanFailure(fail, cell.flags, cell),
        onStage: stage => {
          control.stage(`plan-read-${stage}`);
          check();
          const stats = JSON.parse(db.sql(relationStatsSql, name)) as RelationStats;
          if (positionTables.some(table => !stats?.[table])) throw new Error('missing position or snapshot relation statistics');
          relations[stage] = stats;
        },
      });
      return { path, accessRows, roles: { writerReader, baselineSnapshotReader }, relations, ...read };
    } catch (error) {
      control.abort(error);
      throw error;
    } finally {
      control.stage('plan-fixture-cleanup');
      await Promise.allSettled([writer.close(), reader.close()]);
    }
  });
}
