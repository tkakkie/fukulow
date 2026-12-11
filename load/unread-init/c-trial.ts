import type { Database } from './database.ts';
import type { RecordFailure } from './c-fail-fast.ts';
import type { CControl } from './c-control.ts';
import { cLimits, cProbeTransactions } from './c-limits.ts';
import { allTableStats, beginPhase, positionChanges, requireWriterWal, type RowStats } from './c-accounting.ts';
import { captureRoute, switchState, verifyAccessRows, verifyFrontier, verifyPositionScope } from './c-evidence.ts';
import type { CPoint } from './c-fixture.ts';
import { readTrial, type CReadSql } from './c-reads.ts';
import { measureAccess } from './measure-access.ts';
import { measureMultiChannel } from './multi-channel.ts';
import { captureRuntimeRole, type RuntimeRole } from './runtime-role.ts';
import { warmSenderBaseline } from './sender-timing.ts';
import { sender } from './sql.ts';
import { reviewLocks } from './c-lock-review.ts';
import { plannerDefaultsSql, requirePlannerDefaults } from './c-plan-review.ts';

export async function cTrial(db: Database, seed: string, point: CPoint, enabled: boolean,
    sql: CReadSql, repetitions: number, topicFile: (stage: string) => string, control: CControl, fail: RecordFailure) {
  const tx = cProbeTransactions(point);
  const bounds = { tx, control, fail, rendezvous: cLimits.rendezvous };
  control.stage('sender-baseline');
  const name = 'c_trial';
  const baselineName = 'c_sender_baseline';
  db.clone(baselineName, seed);
  const baseline = db.open(baselineName);
  let senderBaselineMs: number;
  let senderBaseline;
  let baselineState;
  try {
    baselineState = switchState(db, baselineName, enabled);
    senderBaseline = await captureRuntimeRole(baseline, 'senderBaseline');
    senderBaselineMs = await warmSenderBaseline(baseline, sender);
  } catch (error) {
    control.abort(error);
    throw error;
  } finally {
    control.stage('sender-baseline-cleanup');
    await baseline.close();
    db.drop(baselineName);
  }
  control.stage('single-channel-clone');
  db.clone(name, seed);
  const writer = db.open(name);
  const reader = db.open(name);
  try {
    const state = switchState(db, name, enabled);
    requirePlannerDefaults(await writer.query(plannerDefaultsSql));
    const baselineSnapshotReader = await captureRuntimeRole(reader, 'baselineSnapshotReader');
    control.stage('single-channel-barrier');
    const { role: writerReader, senderRole, writerWal, holdMs, ...access } =
      await measureAccess(db, name, writer, point, true, 'none', allTableStats, bounds);
    requireWriterWal(writerWal, 'access');
    if (!writerWal || !holdMs || !access.reviewSamples) throw new Error('missing access evidence');
    const singleLocks = reviewLocks(access.reviewSamples, point, 'single', fail);
    control.stage('single-channel-oracle');
    const route = await captureRoute(writer, point, enabled, fail);
    await verifyFrontier(writer, point, fail);
    const rows = access.deltas as RowStats;
    verifyAccessRows(point, enabled, rows, fail);
    const scope = verifyPositionScope(db, name, fail);
    control.stage('timed-reads');
    const read = await readTrial(db, name, writer, reader, point, sql, repetitions, topicFile, fail,
      plan => control.evidence({ plan }));
    control.stage('ten-channel-setup');
    const { samples, roles, ...multi } = await measureMultiChannel(db, seed, point, 'none',
      { switchState: clone => switchState(db, clone, enabled), before: beginPhase,
        checkScope: clone => verifyPositionScope(db, clone, fail), fail }, bounds);
    requireWriterWal(multi.writerEvidence?.writerWal, 'ten-Channel');
    if (!multi.writerEvidence || !multi.reviewSamples) throw new Error('missing multi-Channel writer evidence');
    const tenLocks = reviewLocks(multi.reviewSamples, point, 'ten', fail);
    verifyAccessRows(point, enabled, multi.writerEvidence.rows, fail);
    const timedRoles: Record<string, RuntimeRole> = { ...roles, writerReader, sender: senderRole, senderBaseline, baselineSnapshotReader };
    return { state, baselineState, route, writerWal, holdMs, access, senderBaselineMs, multiChannelSenders: samples,
      multi: { ...multi, writerEvidence: multi.writerEvidence }, singleLocks, tenLocks, scope,
      roles: timedRoles,
      accessRows: positionChanges(rows), ...read };
  } catch (error) {
    control.abort(error);
    throw error;
  } finally {
    control.stage('timed-trial-cleanup');
    await Promise.allSettled([writer.close(), reader.close()]);
    db.drop(name);
  }
}
