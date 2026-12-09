import { Database, Session } from './database.ts';
import { allTableStats, beginPhase, positionChanges, type RowStats } from './c-accounting.ts';
import { captureRoute, switchState, verifyAccessRows, verifyFrontier } from './c-evidence.ts';
import type { CPoint } from './c-fixture.ts';
import { readTrial, type CReadSql } from './c-reads.ts';
import { measureAccess } from './measure-access.ts';
import { measureMultiChannel } from './multi-channel.ts';
import { captureRuntimeRole, type RuntimeRole } from './runtime-role.ts';
import { warmSenderBaseline } from './sender-timing.ts';
import { sender } from './sql.ts';

export async function cTrial(db: Database, seed: string, point: CPoint, enabled: boolean,
    sql: CReadSql, repetitions: number, topicFile: (stage: string) => string) {
  const name = 'c_trial';
  const baselineName = 'c_sender_baseline';
  db.clone(baselineName, seed);
  const baseline = new Session(db.name, baselineName);
  let senderBaselineMs: number;
  let senderBaseline;
  let baselineState;
  try {
    baselineState = switchState(db, baselineName, enabled);
    senderBaseline = await captureRuntimeRole(baseline, 'senderBaseline');
    senderBaselineMs = await warmSenderBaseline(baseline, sender);
  } finally {
    await baseline.close();
    db.drop(baselineName);
  }
  db.clone(name, seed);
  const writer = new Session(db.name, name);
  const reader = new Session(db.name, name);
  try {
    const state = switchState(db, name, enabled);
    const { role: writerReader, senderRole, writerWal, holdMs, ...access } =
      await measureAccess(db, name, writer, point, true, 'none', allTableStats);
    if (!writerWal || !holdMs) throw new Error('missing access evidence');
    const route = await captureRoute(writer, point, enabled);
    await verifyFrontier(writer, point);
    const rows = access.deltas as RowStats;
    verifyAccessRows(point, enabled, rows);
    const baselineSnapshotReader = await captureRuntimeRole(reader, 'baselineSnapshotReader');
    const read = await readTrial(db, name, writer, reader, point, sql, repetitions, topicFile);
    const { samples, roles, ...multi } = await measureMultiChannel(db, seed, point, 'none',
      { switchState: clone => switchState(db, clone, enabled), before: beginPhase });
    if (!multi.writerEvidence || multi.writerEvidence.writerWal.bytes <= 0) throw new Error('missing multi-Channel writer WAL');
    verifyAccessRows(point, enabled, multi.writerEvidence.rows);
    const timedRoles: Record<string, RuntimeRole> = { ...roles, writerReader, sender: senderRole, senderBaseline, baselineSnapshotReader };
    return { state, baselineState, route, writerWal, holdMs, access, senderBaselineMs, multiChannelSenders: samples,
      multi: { ...multi, writerEvidence: multi.writerEvidence },
      roles: timedRoles,
      accessRows: positionChanges(rows), ...read };
  } finally {
    await Promise.allSettled([writer.close(), reader.close()]);
    db.drop(name);
  }
}
