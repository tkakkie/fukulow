import { stopOnPlanFailure, type RecordFailure } from './c-fail-fast.ts';
import type { CControl } from './c-control.ts';
import { proveInitializerOnClone, verifyFrontier, type InitializerMargin } from './c-evidence.ts';
import type { CPoint } from './c-fixture.ts';
import { nestedInitializer } from './c-nested-writer.ts';
import { collectReadTrial, type CReadSql } from './c-reads.ts';
import type { Session, Database } from './database.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { begin, org, sender } from './sql.ts';

export const plansPerCell = 3;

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
    sql: CReadSql, topicFile: (stage: string) => string, check: () => void, control: CControl, fail: RecordFailure,
    nestedLog: string, recordMargin?: (margin: InitializerMargin) => void) {
  control.stage('plan-clone');
  return withPlanFixture(db, async name => {
    control.stage('plan-seed');
    await seedPlanFixture(sql => db.sql(sql, name), seed, enabled);
    const nested = enabled && point.operation === 'public' && point.members >= 100
      ? await nestedInitializer(db, name, point, nestedLog, fail) : undefined;
    const path = await proveInitializerOnClone(db, name, point, enabled, control, fail, recordMargin);
    db.sql(`ALTER DATABASE ${name} RESET track_functions;`);
    const writer = db.open(name);
    const reader = db.open(name);
    try {
      const writerReader = await captureRuntimeRole(writer, 'writerReader');
      const baselineSnapshotReader = await captureRuntimeRole(reader, 'baselineSnapshotReader');
      const unscoped = await writer.query('SELECT count(*) FROM channels;');
      if (!/^\d+$/.test(unscoped)) throw new Error('missing RLS scope evidence');
      if (unscoped !== '0') fail('RLS exposed Channels without scope', { unscoped });
      await verifyFrontier(writer, point, fail);
      // Preserve the post-access Message at frontier + 1 without a contention probe.
      await writer.query(`${begin}${sender} COMMIT;`);
      control.stage('plan-read-setup');
      const read = await collectReadTrial(db, name, writer, reader, point, sql, topicFile, {
        captures: plansPerCell, capture: cell => cell, fail,
        onCapture: cell => stopOnPlanFailure(fail, cell.flags, cell),
        onPlan: plan => control.evidence({ plan }),
        onStage: stage => {
          control.stage(`plan-read-${stage}`);
          check();
        },
      });
      return { path, nested, accessRows: path.writer.rows, roles: { writerReader, baselineSnapshotReader }, ...read };
    } catch (error) {
      control.abort(error);
      throw error;
    } finally {
      control.stage('plan-fixture-cleanup');
      await Promise.allSettled([writer.close(), reader.close()]);
    }
  });
}
