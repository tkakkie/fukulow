import { gcHoldLimit, setScope } from './c-accounting.ts';
import type { CControl } from './c-control.ts';
import type { LoggedPlan } from './c-explain-log.ts';
import type { RecordFailure } from './c-fail-fast.ts';
import { historicalPairs, type CPoint } from './c-fixture.ts';
import { gcCall, gcVisits, noCursor } from './c-gc.ts';
import { nestedPlanSettings, nestedGcPlans } from './c-nested-writer.ts';
import { planNodes, plannerDefaultsSql, requirePlannerDefaults } from './c-plan-review.ts';
import type { Database } from './database.ts';
import { captureRuntimeRole } from './runtime-role.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const pastEnd = "'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,0::bigint,NULL::uuid";
const mark = (label: string) => `DO $$ BEGIN RAISE NOTICE 'c_gc_capture ${label}'; END $$;`;

function gcStatement(query: string) {
  const text = query.trim();
  if (text.startsWith('WITH page AS')) return 'discovery';
  if (text.startsWith('SELECT FROM public.unread_snapshots s')) return 'header-lock';
  if (text.startsWith('UPDATE public.unread_snapshots s')) return 'retire-header';
  if (text.startsWith('DELETE FROM public.unread_snapshots s')) return 'delete-header';
  if (text.includes('DELETE FROM public.unread_snapshot_own')) return 'delete-own';
  if (text.includes('DELETE FROM public.unread_snapshot_totals')) return 'delete-totals';
  if (text.startsWith('SELECT coalesce(json_agg(q)')) return 'outer-gc-call';
  return text;
}

export function gcPlanVisits(log: string, budget: number, enabled: boolean, fail: RecordFailure) {
  const sections = log.split(/^NOTICE:\s+(?:[A-Z0-9]{5}:\s+)?c_gc_capture (\d+\/(?:work|terminal)) *\r?$/m);
  if (sections.length !== 1 + 4 * budget) throw new Error('missing or partial nested GC plan visits');
  const required = new Set(enabled ? ['header-lock', 'retire-header', 'delete-own', 'delete-totals', 'delete-header'] : []);
  const visits: Record<string, LoggedPlan> = {};
  for (let i = 0; i < budget * 2; i++) {
    const label = sections[1 + 2 * i];
    if (label !== `${Math.floor(i / 2)}/${i % 2 ? 'terminal' : 'work'}`) throw new Error('reordered nested GC plan visits');
    const perStatement: Record<string, number> = {};
    for (const plan of nestedGcPlans(sections[2 + 2 * i])) {
      const statement = gcStatement(plan['Query Text']);
      perStatement[statement] = (perStatement[statement] ?? 0) + 1;
      visits[`${label}/${statement}/${perStatement[statement]}`] = plan;
      required.delete(statement);
      if (statement === 'header-lock') {
        const query = plan['Query Text'];
        if (!/\(s\.organization_id, s\.channel_id, s\.frontier, s\.snapshot_id\)\s*=\s*\(o, candidate\.channel_id, candidate\.frontier, candidate\.snapshot_id\)/.test(query) ||
            !query.includes('FOR UPDATE SKIP LOCKED') || !planNodes(plan.Plan).some(n => n['Node Type'] === 'LockRows' && n['Actual Loops'] > 0)) {
          fail('GC header lock is not the scoped FOR UPDATE SKIP LOCKED lookup', { label, plan });
        }
      }
    }
  }
  if (required.size) throw new Error(`missing nested GC plans: ${[...required].join(', ')}`);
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
SELECT coalesce(json_agg(q),'[]') FROM (${gcCall(cursor)}) q; COMMIT;`));
    const budget = gcVisits(point.topics, historicalPairs(point));
    for (let visit = 0; visit < budget; visit++) {
      control.stage('gc-nested-plan-visit');
      const rows = await run(`${visit}/work`, noCursor);
      if (!Array.isArray(rows) || rows.length > 1) throw new Error('invalid nested GC work cursor');
      const [row] = rows;
      if (row && (!uuid.test(row.channel_id) || !uuid.test(row.snapshot_id) || !Number.isSafeInteger(row.frontier))) {
        throw new Error('invalid nested GC cursor keys');
      }
      const cursor = row ? `'${row.channel_id}'::uuid,${row.frontier}::bigint,'${row.snapshot_id}'::uuid` : pastEnd;
      const terminal = await run(`${visit}/terminal`, cursor);
      if (!Array.isArray(terminal) || terminal.length) throw new Error('invalid nested GC terminal cursor');
    }
    await writer.close();
    const visits = gcPlanVisits(writer.stderr, budget, enabled, fail);
    return { role, visits, log: writer.stderr };
  } finally {
    await writer.close();
    db.drop(name);
  }
}
