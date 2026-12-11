import { stopOnPlanFailure, type RecordFailure } from './c-fail-fast.ts';
import { cLimits } from './c-limits.ts';
import type { Session } from './database.ts';
import { capturePhase, clockMs, gcChunk, gcHoldLimit, gcLock, setScope, wall } from './c-accounting.ts';
import { memberId } from './c-fixture.ts';
import { ownerCounts } from './c-reads.ts';
import { documents, type Plan } from './plans.ts';
import { senderStatement, begin, channel, org } from './sql.ts';
import { cPlanFlags } from './c-plans.ts';
import { collectLocks, type LockSample } from './c-lock-review.ts';

export interface Backlog {
  headers: number;
  retired: number;
  totals: number;
  own: number;
  maxRetiredAgeMs: number;
}
export const backlogSql = `
WITH pending AS MATERIALIZED (
  SELECT s.* FROM unread_snapshots s WHERE s.organization_id=${org} AND NOT EXISTS (
    SELECT FROM channel_read_positions p
    WHERE (p.organization_id,p.channel_id,p.initial_seq,p.snapshot_id)=(s.organization_id,s.channel_id,s.frontier,s.snapshot_id))
)
SELECT json_build_object(
  'headers',(SELECT count(*) FROM pending),'retired',(SELECT count(*) FROM pending WHERE retired_at IS NOT NULL),
  'totals',(SELECT count(*) FROM unread_snapshot_totals d JOIN pending USING (organization_id,channel_id,frontier,snapshot_id)),
  'own',(SELECT count(*) FROM unread_snapshot_own d JOIN pending USING (organization_id,channel_id,frontier,snapshot_id)),
  'maxRetiredAgeMs',(SELECT coalesce(max(extract(epoch FROM clock_timestamp()-retired_at)*1000),0) FROM pending));`;
export const backlog = async (session: Session) => {
  const b = JSON.parse(await session.query(`${setScope}${backlogSql} COMMIT;`)) as Backlog;
  if (!b || ![b.headers, b.retired, b.totals, b.own].every(n => Number.isSafeInteger(n) && n >= 0) ||
    !Number.isFinite(b.maxRetiredAgeMs) || b.maxRetiredAgeMs < 0) throw new Error('missing or invalid GC backlog');
  return b;
};
export const gcVisits = (topics: number, own: number) => Math.floor((topics + own) / gcChunk) + 1;
type Window = { start: number; end: number };
const timeWindow = `SELECT json_build_object('start',:before,'end',${clockMs});`;
export function gcProgress(before: Backlog, after: Backlog, expectedWork: boolean) {
  const removed = before.totals + before.own - after.totals - after.own;
  return expectedWork
    ? removed === Math.min(gcChunk, before.totals + before.own)
      && before.headers === 1 && after.headers <= 1 && after.retired === after.headers
      && (after.totals + after.own > 0 ? after.headers === 1 : after.headers <= 1)
    : before.headers === 0 && after.headers === 0 && removed === 0 && after.retired === 0;
}
export const overlaps = (a: Window, b: Window) => a.start <= b.end && b.start <= a.end;
export function checkGcHold(upper: number, fail: RecordFailure, evidence: unknown) {
  if (!Number.isFinite(upper) || upper < 0) throw new Error('missing or invalid GC hold bracket');
  if (upper > gcHoldLimit) fail('GC lock bracket exceeds limit', evidence);
}

export const gcCall = (cursor: string) => `SELECT * FROM public.unread_snapshot_gc(${org},${cursor})`;
export const noCursor = 'NULL::uuid,NULL::bigint,NULL::uuid';
const cursorSql = `SELECT coalesce(json_agg(q),'[]') FROM (${gcCall(noCursor)}) q;`;
const keyIsSafe = (key: string) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key);

export async function collectGc(writer: Session, observer: Session, reader: Session, sender: Session, marker: Session,
    topics: number, density: number, switched: boolean, fail: RecordFailure) {
  const initial = await backlog(writer);
  const steps = [];
  const issues: string[] = [];
  if (initial.headers !== Number(switched) || initial.totals !== (switched ? topics : 0)
      || initial.own !== (switched ? density : 0) || initial.retired !== 0) fail('unexpected backlog after cohort loss', { initial });
  let before = initial;
  const lockSamples: LockSample[] = [];
  // Both arms issue the same number of GC/competing workload transactions.
  // Also allow one final header-only visit if a full chunk left it behind.
  const budget = gcVisits(topics, density);
  await reader.query(`${begin} SET LOCAL plan_cache_mode=force_custom_plan;
EXPLAIN (ANALYZE,TIMING OFF,BUFFERS,FORMAT JSON) EXECUTE ${ownerCounts}; COMMIT;`);
  for (let visit = 0; visit < budget; visit++) {
    const expectedWork = switched && before.headers === 1;
    const probes = visit === 0 || visit === budget - 1;
    const phase = await capturePhase(writer, observer, async () => {
      if (!probes) return gcTransaction(writer, fail);
      // Hold #142 before starting all three independent workload backends.
      // The bracket includes this synchronization and the release at COMMIT.
      const locked = await writer.query(`${setScope} SET LOCAL statement_timeout='${gcHoldLimit}ms';
${wall('before_lock')}
SELECT pg_try_advisory_xact_lock(${gcLock});
${wall('after_lock')}`);
      if (locked !== 't') throw new Error('GC probe did not acquire #142');
      lockSamples.push(await collectLocks(observer));
      const suffix = visit === 0 ? 'first' : 'last';
      const readers = [
        reader.query(`${wall('before')} ${begin} SET LOCAL plan_cache_mode=force_custom_plan;
EXPLAIN (ANALYZE,TIMING OFF,BUFFERS,SETTINGS,FORMAT JSON) EXECUTE ${ownerCounts}; COMMIT; ${timeWindow}`),
        sender.query(`${wall('before')} ${begin}${senderStatement(channel, `gc-probe-${suffix}`)} COMMIT; ${timeWindow}`),
        marker.query(`${wall('before')} ${begin} SET LOCAL lock_timeout='${cLimits.sql.gcAndMark}ms';
EXPLAIN (ANALYZE,BUFFERS,WAL,TIMING OFF,FORMAT JSON)
UPDATE channel_read_positions SET read_seq=GREATEST(read_seq,initial_seq+1)
WHERE organization_id=${org} AND channel_id=${channel} AND member_id=${memberId(0)};
ROLLBACK; ${timeWindow}`),
      ];
      const sample = async () => { lockSamples.push(await collectLocks(observer)); };
      const [result, readText, sendText, markText] = await Promise.all([gcTransaction(writer, fail, true, sample), ...readers]);
      const parse = (value: string) => {
        const data = documents(value);
        const window = data.at(-1) as Window;
        if (!window || ![window.start, window.end].every(Number.isFinite) || window.end < window.start) {
          throw new Error('missing or invalid GC competitor timing window');
        }
        return { ...window, latencyMs: window.end - window.start, plans: data.filter(Array.isArray) as Plan[][] };
      };
      const read = parse(readText);
      const send = parse(sendText);
      const mark = parse(markText);
      const concurrent = [read, send, mark].every(p => overlaps(p, { start: result.lock.after, end: result.lock.committed }));
      return { ...result, probes: { read, send, mark, concurrent,
        flags: read.plans.flatMap(([plan]) => cPlanFlags(plan, 'counts', topics, 1, 51)) } };
    });
    if ('probes' in phase.result && phase.result.probes) stopOnPlanFailure(fail, phase.result.probes.flags, { visit, phase });
    const after = await backlog(writer);
    if (!gcProgress(before, after, expectedWork) ||
        Boolean(phase.result.cursor) !== expectedWork || phase.result.cursorEnd.length) {
      fail('GC batch progress/cursor mismatch', { visit, phase, before, after });
    }
    steps.push({ ...phase, backlog: after });
    before = after;
  }
  if (before.headers || before.totals || before.own || before.retired) fail('GC did not reach quiescence within the batch budget', { initial, steps, before });
  return { initial, steps, issues, budget, lockSamples };
}

async function gcTransaction(writer: Session, fail: RecordFailure, started = false, sample?: () => Promise<void>) {
  const start = started ? '' : `${setScope} SET LOCAL statement_timeout='${gcHoldLimit}ms';
${wall('before_lock')}`;
  const commit = `
${wall('before_commit')} COMMIT;
SELECT json_build_object('before',:before_lock,'after',${started ? ':after_lock' : ':before_lock'},
  'commit',:before_commit,'committed',${clockMs});`;
  let raw: string;
  if (sample) {
    const rows = await writer.query(`${start}${cursorSql}`);
    await sample();
    raw = rows + '\n' + await writer.query(commit);
  } else raw = await writer.query(`${start}${cursorSql}${commit}`);
  const [rows, bracket] = documents(raw) as [{ channel_id: string; frontier: number; snapshot_id: string }[],
    { before: number; after: number; commit: number; committed: number }];
  if (!Array.isArray(rows) || !bracket || ![bracket.before, bracket.after, bracket.commit, bracket.committed].every(Number.isFinite)
    || bracket.before > bracket.after || bracket.after > bracket.commit || bracket.commit > bracket.committed) {
    throw new Error('missing or invalid GC work transaction evidence');
  }
  const upper = bracket.committed - bracket.before;
  checkGcHold(upper, fail, { transaction: 'GC work', bracket });
  const [cursor] = rows;
  if (cursor) {
    if (rows.length !== 1 || ![cursor.channel_id, cursor.snapshot_id].every(keyIsSafe) || !Number.isSafeInteger(cursor.frontier)) {
      throw new Error('invalid GC cursor');
    }
  }
  // Issue a terminal cursor transaction on both arms, including the switched-off control.
  const key = cursor ? `'${cursor.channel_id}'::uuid,${cursor.frontier}::bigint,'${cursor.snapshot_id}'::uuid`
    : "'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,0::bigint,NULL::uuid";
  const terminal = `${setScope} SET LOCAL statement_timeout='${gcHoldLimit}ms';
${wall('before_cursor')}
SELECT coalesce(json_agg(q),'[]') FROM (${gcCall(key)}) q;`;
  const terminalCommit = `COMMIT; SELECT json_build_object('upper',${clockMs}-:before_cursor);`;
  let terminalRaw: string;
  if (sample) {
    const rows = await writer.query(terminal);
    await sample();
    terminalRaw = rows + '\n' + await writer.query(terminalCommit);
  } else terminalRaw = await writer.query(terminal + terminalCommit);
  const [cursorEnd, cursorHold] = documents(terminalRaw) as [unknown[], { upper: number }];
  if (!Array.isArray(cursorEnd) || !cursorHold) throw new Error('missing or invalid GC terminal transaction evidence');
  checkGcHold(cursorHold.upper, fail, { transaction: 'GC terminal cursor', cursor, cursorHold });
  return { cursor: cursor ?? null, cursorEnd, cursorHoldMs: cursorHold.upper,
    lock: { ...bracket, lower: started ? bracket.commit - bracket.after : 0, upper } };
}
