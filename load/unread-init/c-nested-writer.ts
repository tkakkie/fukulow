import { basename } from 'node:path';
import { archivePlanNotices, planNotices } from './c-explain-log.ts';
import type { RecordFailure } from './c-fail-fast.ts';
import { frontier, historicalPairs, useSnapshot, type CPoint } from './c-fixture.ts';
import { cProbeTransactions } from './c-limits.ts';
import { planNodes, rowVisits, plannerDefaultsSql, requirePlannerDefaults } from './c-plan-review.ts';
import type { Plan } from './plans.ts';
import type { Database } from './database.ts';
import { barrier, channel, org } from './sql.ts';

export const explainWriter = (sql: string) => `EXPLAIN (ANALYZE,BUFFERS,WAL,TIMING OFF,SETTINGS,FORMAT JSON) ${sql};`;
export const densityCutoff = (point: CPoint) => Math.floor(point.topics * point.members * 5 / 100);

export function densityIssues(plan: Plan & { 'Query Text': string }, point: CPoint) {
  const nodes = planNodes(plan.Plan);
  const expected = Math.min(historicalPairs(point), densityCutoff(point) + 1);
  const limits = nodes.filter(n => n['Node Type'] === 'Limit' && n['Actual Loops'] === 1);
  return [
    ...(!/SELECT FROM appended LIMIT density_cap \+ 1\b/.test(plan['Query Text']) ||
      limits.length !== 1 || limits[0]['Actual Rows'] !== expected
      ? ['density search did not establish cutoff-plus-one termination'] : []),
    ...(limits.flatMap(planNodes).some(n => rowVisits(n) >= point.topics * point.members)
      ? ['density search visited a full Topic × Member product'] : []),
  ];
}

export async function nestedInitializer(db: Database, seed: string, point: CPoint, out: string, fail: RecordFailure) {
  const name = 'c_nested_initializer';
  db.clone(name, seed);
  db.sql(nestedPlanSettings(name));
  // Run the real initializer as the trigger owner's role. Calling it directly
  // keeps dense Eager fallback and its per-row ordinal triggers out of this trace.
  const writer = db.open(name, 'postgres', 16_384);
  const stderr = writer.child.stderr;
  if (!stderr) throw new Error('missing initializer plan stream');
  const capture = archivePlanNotices(stderr, out, isInitializerPlan);
  void capture.catch(() => {});
  try {
    requirePlannerDefaults(await writer.query(plannerDefaultsSql));
    const tx = cProbeTransactions(point);
    const identity = await writer.query('SELECT current_user;');
    const statement = `SELECT public.unread_snapshot_initialize(${org},${channel},${frontier(point)}::bigint);`;
    const result = await writer.query(`${tx.access}
DO $$ BEGIN PERFORM pg_advisory_xact_lock(hashtextextended(${org}::text,142)); END $$;
DO $$ BEGIN PERFORM ${barrier(true).replace(/^SELECT /, '')} END $$;
${statement} ROLLBACK;`);
    await writer.close();
    const { plans, parsed } = await capture;
    const construction = plans.filter(plan => /^WITH admitted AS MATERIALIZED\b/.test(plan['Query Text'].trim()));
    if (construction.length !== 1 || !/^(t|f)$/.test(result)) throw new Error('missing or partial nested initializer evidence');
    const issues = densityIssues(construction[0], point);
    if (result !== (useSnapshot(point, true) ? 't' : 'f')) issues.push('nested initializer returned an unexpected route');
    if (issues.length) fail(issues.join(', '), { statement, result, plans, log: basename(out) });
    return { role: identity, statement, result, cutoff: densityCutoff(point), plans, loggedStatements: parsed, log: basename(out) };
  } finally {
    await writer.close();
    // Await the output stream before removing the disposable database.
    await capture.catch(() => {});
    db.drop(name);
  }
}

export function isInitializerPlan(sql: string) {
  return /^(?:WITH admitted AS MATERIALIZED|SELECT count\(\*\)[\s\n]*FROM public\.(?:topics|users)|SELECT EXISTS\s*\(SELECT FROM public\.messages|EXISTS\s*\(SELECT FROM public\.messages)/.test(sql);
}

export const nestedPlanSettings = (name: string) => [
  "session_preload_libraries='auto_explain'", "auto_explain.log_min_duration=0",
  "auto_explain.log_level='notice'", "auto_explain.log_format='json'", "auto_explain.log_nested_statements=on",
  "auto_explain.log_analyze=on", "auto_explain.log_timing=off", "auto_explain.log_buffers=on",
  "auto_explain.log_wal=on", "auto_explain.log_triggers=on", "auto_explain.log_settings=on",
  "auto_explain.log_parameter_max_length=0",
].map(setting => `ALTER DATABASE ${name} SET ${setting};`).join('\n');

export function nestedGcPlans(stderr: string) {
  const capture = planNotices(query => !/^SELECT 1;?$/i.test(query));
  capture.push(stderr);
  const { plans } = capture.finish();
  if (!plans.some(plan => plan['Query Text'].trim().startsWith('WITH page AS MATERIALIZED'))) {
    throw new Error('missing nested GC discovery plan');
  }
  return plans;
}
