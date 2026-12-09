import { Database, Session } from './database.ts';
import { allTableStats, capturePhase, lifecycleTotals, positionTables, storageSql, type RowStats } from './c-accounting.ts';
import { captureRoute, switchState, verifyAccessRows } from './c-evidence.ts';
import { frontier, historicalPairs, memberId, type CPoint } from './c-fixture.ts';
import { collectGc } from './c-gc.ts';
import { normalizedParents, normalizedTopics, prepareReads, type CReadSql } from './c-reads.ts';
import { measureAccess } from './measure-access.ts';
import { documents } from './plans.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { clockStart, clockEnd } from './sender-timing.ts';
import { begin, channel, org, postGrant } from './sql.ts';
import { captureTopicPositions, snapshotTopicPositions } from './topic-positions.ts';

export function advancingMarks(point: CPoint, index: number) {
  // Set-based form of locking the parent then trying UPDATE before INSERT.
  // The fixture has stable visibility and W throughout each mark transaction.
  return `
SELECT id FROM users WHERE organization_id=${org} AND id=${memberId(index)} FOR SHARE;
SELECT read_seq FROM channel_read_positions
  WHERE organization_id=${org} AND channel_id=${channel} AND member_id=${memberId(index)} FOR UPDATE;
WITH requested AS MATERIALIZED (
  SELECT organization_id,channel_id,id AS topic_id,last_seq AS read_seq
  FROM topics WHERE organization_id=${org} AND channel_id=${channel}
     AND split_part(name,' ',2)::int%10=0
), changed AS (
  UPDATE topic_read_positions p SET read_seq=GREATEST(p.read_seq,d.read_seq)
  FROM requested d WHERE (p.organization_id,p.channel_id,p.member_id,p.topic_id)
   =(d.organization_id,d.channel_id,${memberId(index)},d.topic_id) RETURNING p.topic_id
)
INSERT INTO topic_read_positions (organization_id,channel_id,member_id,topic_id,read_seq)
SELECT d.organization_id,d.channel_id,${memberId(index)},d.topic_id,d.read_seq
FROM requested d WHERE NOT EXISTS (SELECT FROM changed WHERE changed.topic_id=d.topic_id)`;
}
const lossSql = `UPDATE channels SET visibility='private' WHERE organization_id=${org} AND id=${channel}`;
export const lifecycleRoleKeys = ['lifecycleWriter', 'accessSender', 'gcReader', 'gcSender', 'gcMarker'] as const;

export async function measureLifecycle(db: Database, seed: string, p: CPoint, enabled: boolean,
    sql: CReadSql, topicFile: string) {
  const name = 'c_lifecycle';
  db.clone(name, seed);
  const writer = new Session(db.name, name);
  const observer = new Session(db.name, name, 'postgres');
  const vacuum = new Session(db.name, name, 'postgres');
  const reader = new Session(db.name, name);
  const sender = new Session(db.name, name);
  const marker = new Session(db.name, name);
  try {
    const state = switchState(db, name, enabled);
    db.sql(positionTables.map(t => `ALTER TABLE public.${t} SET (autovacuum_enabled=false);`).join('\n'), name);
    const [lifecycleWriter, gcReader, gcSender, gcMarker] = await Promise.all([
      captureRuntimeRole(writer, 'lifecycleWriter'), captureRuntimeRole(reader, 'gcReader'),
      captureRuntimeRole(sender, 'gcSender'), captureRuntimeRole(marker, 'gcMarker'),
    ]);
    const access = await measureAccess(db, name, writer, p, true, 'none', allTableStats);
    if (!access.writerWal) throw new Error('missing lifecycle access WAL');
    verifyAccessRows(p, enabled, access.deltas as RowStats);
    const route = await captureRoute(writer, p, enabled);
    await writer.query(`${begin}${postGrant(p.topics, frontier(p), false, true)} COMMIT;`);
    db.sql('ANALYZE;', name);
    const marks = await capturePhase(writer, observer, async () => {
      const plans = [];
      const statements = [];
      let commitMs = 0;
      for (let index = 1; index <= p.members; index++) {
        const statement = `${clockStart}
${begin} SET LOCAL lock_timeout='5s';
EXPLAIN (ANALYZE,BUFFERS,WAL,TIMING OFF,FORMAT JSON) ${advancingMarks(p, index).split(';\n').join(';\nEXPLAIN (ANALYZE,BUFFERS,WAL,TIMING OFF,FORMAT JSON) ')};
COMMIT; ${clockEnd}`;
        const raw = await writer.query(statement);
        statements.push(statement);
        const parts = documents(raw);
        plans.push(parts.filter(Array.isArray));
        commitMs += (parts.at(-1) as { latency_ms: number }).latency_ms;
      }
      return { statements, plans, commitMs };
    });
    const parents = JSON.parse(await writer.query(`${begin}${normalizedParents} COMMIT;`));
    await snapshotTopicPositions(writer, normalizedTopics);
    const topics = await captureTopicPositions(writer, topicFile);
    const lossStatement = `${begin} EXPLAIN (ANALYZE,BUFFERS,WAL,TIMING OFF,FORMAT JSON) ${lossSql}; COMMIT;`;
    const loss = await capturePhase(writer, observer, async () => ({ statement: lossStatement,
      plans: documents(await writer.query(lossStatement)) }));
    const cohortLeft = Number(await writer.query(`${begin}
SELECT count(*) FROM channel_read_positions WHERE organization_id=${org} AND channel_id=${channel} AND member_id<>${memberId(0)};
COMMIT;`));
    const markRows = marks.rows.topic_read_positions;
    const sparseRows = p.members * Math.floor(p.topics / 10);
    const issues = [];
    if (markRows.insert !== (enabled ? sparseRows : 0) || markRows.update !== (enabled ? 0 : sparseRows) || markRows.delete !== 0) {
      issues.push('lifecycle did not advance exactly 10% of Topic positions');
    }
    if (cohortLeft !== 0 || loss.rows.channel_read_positions.delete !== p.members ||
        loss.rows.topic_read_positions.delete !== (enabled ? sparseRows : p.members * p.topics)) {
      issues.push('cohort loss did not remove the admitted positions');
    }
    await reader.query(prepareReads(sql));
    const gc = await collectGc(writer, observer, reader, sender, marker, p.topics, historicalPairs(p), enabled);
    const beforeVacuum = JSON.parse(await observer.query(storageSql));
    // VACUUM requires table ownership/MAINTAIN. Record WAL and reclaimed space
    // for this maintenance command without using its owner latency in inference.
    const vacuumSql = `VACUUM (VERBOSE, ANALYZE, TRUNCATE TRUE) ${positionTables.map(t => 'public.' + t).join(',')};`;
    const { elapsedMs: _diagnostic, ...maintenance } = await capturePhase(vacuum, observer, () => vacuum.query(vacuumSql));
    const afterVacuum = JSON.parse(await observer.query(storageSql));
    const reclaim = Object.fromEntries(positionTables.map(t => [t, {
      totalBytes: beforeVacuum[t].totalBytes - afterVacuum[t].totalBytes,
      deadTuples: beforeVacuum[t].deadTuples - afterVacuum[t].deadTuples,
    }]));
    const accessPhase = { elapsedMs: access.latencyMs, rows: access.deltas as RowStats, writerWal: access.writerWal, clusterWalBytes: access.walBytes };
    // The concurrent marker rolls back. PostgreSQL tuple statistics can
    // include attempted DML, so only the GC-owned relations enter these deltas.
    const gcPhases = gc.steps.map(step => ({ ...step, rows: {
      ...step.rows, channel_read_positions: { insert: 0, update: 0, delete: 0 },
      topic_read_positions: { insert: 0, update: 0, delete: 0 },
    } }));
    const totals = lifecycleTotals([accessPhase, marks, loss, ...gcPhases, { ...maintenance, elapsedMs: 0 }]);
    return { state, route, access, marks, loss, gc, cohortLeft, issues: [...issues, ...gc.issues],
      vacuum: { ...maintenance, sql: vacuumSql, verbose: vacuum.stderr, before: beforeVacuum, after: afterVacuum, reclaim },
      totals, oracle: { parents, topics }, roles: { lifecycleWriter, accessSender: access.senderRole, gcReader, gcSender, gcMarker } };
  } finally {
    await writer.close();
    await Promise.allSettled([observer, vacuum, reader, sender, marker].map(s => s.close()));
    db.drop(name);
  }
}
