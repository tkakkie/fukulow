import { gcChunk, gcHoldLimit, setScope } from './c-accounting.ts';
import type { CControl } from './c-control.ts';
import { planNotices, type LoggedPlan } from './c-explain-log.ts';
import type { RecordFailure } from './c-fail-fast.ts';
import { historicalPairs, type CPoint } from './c-fixture.ts';
import { gcCall, gcVisits, noCursor } from './c-gc.ts';
import { nestedPlanSettings } from './c-nested-writer.ts';
import { planNodes, plannerDefaultsSql, requirePlannerDefaults } from './c-plan-review.ts';
import type { Database } from './database.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { org } from './sql.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const pastEnd = "'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,0::bigint,NULL::uuid";
const mark = (label: string) => `DO $$ BEGIN RAISE NOTICE 'c_gc_capture ${label}'; END $$;`;
const gcQuery = (cursor: string) => `SELECT coalesce(json_agg(q),'[]') FROM (${gcCall(cursor)}) q;`;
const scopeQuery = `SELECT set_config('fukulow.organization_id',${org}::text,true)`;

// PostgreSQL logs these FK trigger probes as separate nested statements.
function keyShare(table: string, fromParent: boolean, keys: string[]) {
  const where = keys.map((key, i) => {
    const column = `"${key}"`;
    const parameter = `$${i + 1}`;
    return (fromParent ? [parameter, column] : [column, parameter]).join(' OPERATOR(pg_catalog.=) ');
  }).join(' AND ');
  return `SELECT 1 FROM ONLY "public"."${table}" x WHERE ${where} FOR KEY SHARE OF x`;
}
const headerKey = ['organization_id', 'channel_id', 'frontier', 'snapshot_id'];
const topicKey = [...headerKey, 'topic_id'];
const keySharePlans = new Map([
  [keyShare('unread_snapshot_totals', false, topicKey), 'fk-total-key'],
  [keyShare('unread_snapshot_own', true, topicKey), 'fk-own-reference'],
  [keyShare('unread_snapshots', false, headerKey), 'fk-header-key'],
  [keyShare('unread_snapshot_totals', true, headerKey), 'fk-total-reference'],
  [keyShare('channel_read_positions', true, ['organization_id', 'channel_id', 'initial_seq', 'snapshot_id']), 'fk-position-reference'],
]);

function gcStatement(query: string, outerQuery: string) {
  const text = query.trim();
  if (text === scopeQuery) return 'scope';
  if (text === outerQuery) return 'outer-gc-call';
  if (text.startsWith('WITH page AS MATERIALIZED (')) return 'discovery';
  if (text === 'SELECT candidate.channel_id, candidate.frontier, candidate.snapshot_id') return 'return-cursor';
  if (text.startsWith('SELECT FROM public.unread_snapshots s')) return 'header-lock';
  if (text.startsWith('EXISTS (SELECT FROM public.channel_read_positions p')) return 'reference-check';
  if (text.startsWith('UPDATE public.unread_snapshots s SET retired_at = clock_timestamp()')) return 'retire-header';
  if (text.startsWith('DELETE FROM public.unread_snapshots s')) return 'delete-header';
  if (text.startsWith('WITH batch AS (')) {
    if (text.includes('DELETE FROM public.unread_snapshot_own d USING batch b')) return 'delete-own';
    if (text.includes('DELETE FROM public.unread_snapshot_totals d USING batch b')) return 'delete-totals';
  }
  return keySharePlans.get(text);
}

export function gcPlanVisits(log: string, terminalCursors: string[], initial: { own: number; totals: number }, fail: RecordFailure) {
  const sections = log.split(/^NOTICE:\s+(?:[A-Z0-9]{5}:\s+)?c_gc_capture (\d+\/(?:work|terminal)) *\r?$/m);
  if (sections.length !== 1 + 4 * terminalCursors.length) throw new Error('missing or partial nested GC plan visits');
  let { own, totals } = initial;
  const visits: Record<string, LoggedPlan> = {};
  for (let i = 0; i < 2 * terminalCursors.length; i++) {
    const label = sections[1 + 2 * i];
    const visit = Math.floor(i / 2);
    const terminal = i % 2 === 1;
    if (label !== `${visit}/${terminal ? 'terminal' : 'work'}`) throw new Error('reordered nested GC plan visits');
    const expected: Record<string, number> = { scope: 1, discovery: 1, 'outer-gc-call': 1 };
    if (!terminal && own + totals > 0) {
      Object.assign(expected, { 'return-cursor': 1, 'header-lock': 1, 'reference-check': 1, 'retire-header': 1, 'delete-own': 1 });
      const removedOwn = Math.min(own, gcChunk);
      own -= removedOwn;
      if (removedOwn < gcChunk) {
        const removedTotals = Math.min(totals, gcChunk - removedOwn);
        totals -= removedTotals;
        // The header DELETE runs even if totals remain. Its FK probes run only when it deletes the header.
        Object.assign(expected, { 'delete-totals': 1, 'delete-header': 1,
          'fk-total-key': removedTotals, 'fk-own-reference': removedTotals,
          'fk-header-key': Number(totals === 0), 'fk-total-reference': Number(totals === 0),
          'fk-position-reference': Number(totals === 0) });
      }
    }
    const outerQuery = gcQuery(terminal ? terminalCursors[visit] : noCursor);
    const capture = planNotices(() => true);
    capture.push(sections[2 + 2 * i]);
    const perStatement: Record<string, number> = {};
    for (const plan of capture.finish().plans) {
      const statement = gcStatement(plan['Query Text'], outerQuery);
      if (!statement) throw new Error(`unexpected nested GC statement at ${label}: ${plan['Query Text']}`);
      perStatement[statement] = (perStatement[statement] ?? 0) + 1;
      if (perStatement[statement] > (expected[statement] ?? 0)) {
        throw new Error(`extra nested GC plan at ${label}/${statement}`);
      }
      visits[`${label}/${statement}/${perStatement[statement]}`] = plan;
      if (statement === 'header-lock') {
        const query = plan['Query Text'];
        if (!/\(s\.organization_id, s\.channel_id, s\.frontier, s\.snapshot_id\)\s*=\s*\(o, candidate\.channel_id, candidate\.frontier, candidate\.snapshot_id\)/.test(query) ||
            !query.includes('FOR UPDATE SKIP LOCKED') || !planNodes(plan.Plan).some(n => n['Node Type'] === 'LockRows' && n['Actual Loops'] > 0)) {
          fail('GC header lock is not the scoped FOR UPDATE SKIP LOCKED lookup', { label, plan });
        }
      }
    }
    for (const [statement, count] of Object.entries(expected)) {
      if ((perStatement[statement] ?? 0) < count) throw new Error(`missing nested GC plan at ${label}/${statement}`);
    }
  }
  return visits;
}

export async function captureGcPlans(db: Database, name: string, point: CPoint, enabled: boolean, control: CControl, fail: RecordFailure) {
  db.sql(nestedPlanSettings(name));
  const writer = db.open(name);
  try {
    const role = await captureRuntimeRole(writer, 'untimedNestedGc');
    requirePlannerDefaults(await writer.query(plannerDefaultsSql));
    const run = async (label: string, cursor: string) => JSON.parse(await writer.query(`${mark(label)}
${setScope} SET LOCAL statement_timeout='${gcHoldLimit}ms';
    ${gcQuery(cursor)} COMMIT;`));
    const density = historicalPairs(point);
    const budget = gcVisits(point.topics, density);
    const terminalCursors: string[] = [];
    for (let visit = 0; visit < budget; visit++) {
      control.stage('gc-nested-plan-visit');
      const rows = await run(`${visit}/work`, noCursor);
      if (!Array.isArray(rows) || rows.length > 1) throw new Error('invalid nested GC work cursor');
      const [row] = rows;
      if (row && (!uuid.test(row.channel_id) || !uuid.test(row.snapshot_id) || !Number.isSafeInteger(row.frontier))) {
        throw new Error('invalid nested GC cursor keys');
      }
      const cursor = row ? `'${row.channel_id}'::uuid,${row.frontier}::bigint,'${row.snapshot_id}'::uuid` : pastEnd;
      terminalCursors.push(cursor);
      const terminal = await run(`${visit}/terminal`, cursor);
      if (!Array.isArray(terminal) || terminal.length) throw new Error('invalid nested GC terminal cursor');
    }
    await writer.close();
    const visits = gcPlanVisits(writer.stderr, terminalCursors, { own: enabled ? density : 0, totals: enabled ? point.topics : 0 }, fail);
    return { role, visits, log: writer.stderr };
  } finally {
    await writer.close();
  }
}
