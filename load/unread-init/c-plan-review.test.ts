import assert from 'node:assert/strict';
import test from 'node:test';
import { cMatrix } from './c-fixture.ts';
import { emptyReview, reviewPlanSeries } from './c-match-review.ts';
import { densityCutoff, densityIssues, isInitializerPlan, nestedGcPlans } from './c-nested-writer.ts';
import { planNotices } from './c-explain-log.ts';
import { gcPlanVisits } from './c-gc-plans.ts';
import { comparePlans, requirePlannerDefaults, tempIo, type PlanNode } from './c-plan-review.ts';
import { cPlanFlags, planGate } from './c-plans.ts';
import type { Plan } from './plans.ts';

const node = (type: string, fields: Partial<PlanNode> = {}): PlanNode =>
  ({ 'Node Type': type, 'Actual Rows': 1, 'Actual Loops': 1, 'Plan Rows': 1, ...fields });
const plan = (root: PlanNode): Plan => ({ 'Execution Time': 1, Plan: root });

test('matched plan warnings include only new or worsened active work', () => {
  const quiet = plan(node('Result'));
  for (const [kind, flagged] of [
    ['sequential scan', node('Seq Scan', { 'Relation Name': 'tiny' })],
    ['sort', node('Sort')],
    ['materialization', node('Materialize')],
    ['hash batching', node('Hash', { 'Hash Batches': 2 })],
    ['spill', node('Sort', { 'Sort Space Type': 'Disk', 'Sort Space Used': 10 })],
  ] as const) {
    assert.equal(comparePlans(quiet, plan(flagged)).some(w => w.kind === kind), true, kind);
    assert.deepEqual(comparePlans(plan(flagged), plan(flagged)), []);
    assert.deepEqual(comparePlans(quiet, plan({ ...flagged, 'Actual Loops': 0 })), []);
    assert.equal(comparePlans(plan(flagged), plan({ ...flagged, 'Actual Loops': 2 })).some(w => w.kind === kind), true, kind);
  }
  assert.equal(comparePlans(plan(node('Hash', { 'Hash Batches': 2 })), plan(node('Hash', { 'Hash Batches': 4 })))[0].severity, 4);
  assert.ok(comparePlans(quiet, plan(node('Aggregate', { 'HashAgg Batches': 1, 'Disk Usage': 32 }))).some(w => w.kind === 'spill'));
  const large = node('Sort', { 'Actual Rows': 80, 'Plan Rows': 80 });
  const small = node('Sort', { 'Actual Rows': 10, 'Plan Rows': 10 });
  assert.deepEqual(comparePlans(plan(node('Append', { Plans: [large, small] })),
    plan(node('Append', { Plans: [small, large] }))), []);
});

test('estimate warning uses 10x and 100 total visits, including filtered work', () => {
  const estimated = (actual: number, estimate: number, rowsRemoved = 0) => plan(node('Index Scan', {
    'Actual Rows': actual, 'Plan Rows': estimate, 'Rows Removed by Filter': rowsRemoved,
  }));
  const count = (a: Plan, b: Plan) => comparePlans(a, b).filter(w => w.kind === 'row estimate').length;
  assert.equal(count(estimated(100, 100), estimated(100, 10)), 1);
  assert.equal(count(estimated(100, 100), estimated(100, 1000)), 1);
  assert.equal(count(estimated(100, 100), estimated(99, 9)), 0);
  assert.equal(count(estimated(100, 100), estimated(100, 11)), 0);
  assert.equal(count(estimated(100, 10), estimated(100, 10)), 0);
  assert.equal(count(estimated(100, 10), estimated(100, 5)), 1);
  assert.equal(count(estimated(1, 10), estimated(1, 10, 99)), 1);
});

test('small or forced-index plans never excuse absolute violations; temp I/O requires review', () => {
  const scan = node('Index Scan', { 'Relation Name': 'topic_read_positions', 'Rows Removed by Join Filter': 51,
    ...{ 'Index Cond': 'organization_id = $1' } });
  const forPage = (limited: PlanNode, work: PlanNode) => plan(node('Nested Loop', {
    'Subplan Name': 'CTE page_positions', Plans: [limited, work],
  }));
  assert.deepEqual(cPlanFlags(forPage(node('Limit'), { ...scan, 'Rows Removed by Join Filter': 50 }), 'projection', 10, 1, 51), []);
  for (const bad of [forPage(node('Limit'), scan), forPage(node('Result'), node('Limit', { Plans: [scan] })),
    forPage(node('Limit', { Plans: [scan] }), node('Result')), forPage(node('Limit'), { ...scan,
      'Rows Removed by Join Filter': 0, ...{ 'Index Cond': '(organization_id = $1 OR true)' } })]) {
    assert.equal(planGate(cPlanFlags(bad, 'projection', 10, 1, 51)).verdict, 'fail');
  }
  const temp = plan(node('Result', { Plans: [node('Sort', { 'Temp Written Blocks': 1 })] }));
  assert.equal(tempIo(temp), true);
  assert.equal(planGate(cPlanFlags(temp, 'counts', 10, 1, 51)).verdict, 'inconclusive');
  assert.throws(() => requirePlannerDefaults('["enable_seqscan"]'), /nondefault planner/);
  requirePlannerDefaults('[]');
});

test('matched audit rejects partial plans and retains warnings for the exact cell', () => {
  const eager = plan(node('Result'));
  const candidate = plan(node('Seq Scan', { 'Relation Name': 'small' }));
  const review = emptyReview();
  reviewPlanSeries(review, 'baseline/counts/custom', [[eager]], [[candidate]], 1);
  assert.match(review.warnings[0], /baseline\/counts\/custom\/1.*sequential scan.*small/);
  assert.throws(() => reviewPlanSeries(emptyReview(), 'cell', [[eager]], [], 1), /partial plan series/);
  assert.throws(() => reviewPlanSeries(emptyReview(), 'cell', [[eager]], [[candidate, candidate]], 1), /partial plan series/);
});

test('actual density limit stops at cutoff plus one and rejects skipped or materialized product evidence', () => {
  const point = cMatrix(false)[25];
  const text = 'WITH admitted AS MATERIALIZED ( ... ), density AS (SELECT count(*) FROM (SELECT FROM appended LIMIT density_cap + 1) own_pairs)';
  const trace = (root: PlanNode, query = text) => ({ ...plan(root), 'Query Text': query });
  assert.equal(densityCutoff(point), 500000);
  assert.equal(isInitializerPlan(text), true);
  assert.equal(isInitializerPlan('SELECT pg_backend_pid()'), false);
  const limit = node('Limit', { 'Actual Rows': 500001 });
  assert.deepEqual(densityIssues(trace(limit), point), []);
  assert.match(densityIssues(trace(limit, text.replace('density_cap + 1', '500000')), point)[0], /termination/);
  assert.match(densityIssues(trace({ ...limit, 'Actual Loops': 0 }), point)[0], /termination/);
  assert.match(densityIssues(trace({ ...limit, Plans: [node('Materialize', { 'Actual Rows': 10000000 })] }), point)[0], /Topic × Member/);
  assert.deepEqual(densityIssues(trace({ ...limit, 'Actual Rows': 500000 }), cMatrix(false)[24]), []);
});

const notice = (query: string, root = node('Result')) => 'NOTICE:  00000: duration: 1.000 ms  plan:\n' +
  JSON.stringify({ 'Query Text': query, Plan: root }, null, 2) + '\nCONTEXT: function\n';

test('nested GC logs must contain analyzed discovery from inside the product function', () => {
  const raw = notice('WITH page AS MATERIALIZED (...) SELECT ...') + '\n' + notice('SELECT * FROM unread_snapshot_gc(...)');
  assert.equal(nestedGcPlans(raw).length, 2);
  assert.equal(nestedGcPlans(raw)[0]['Execution Time'], 1);
  assert.throws(() => nestedGcPlans(notice('SELECT * FROM unread_snapshot_gc(...)')), /missing nested GC discovery/);
  assert.throws(() => nestedGcPlans(''), /missing nested GC discovery/);
});

test('nested notices may span chunks but truncated JSON cannot pass collection', () => {
  const raw = notice('WITH admitted AS MATERIALIZED (...)');
  const sink = planNotices(isInitializerPlan);
  for (let pos = 0; pos < raw.length; pos += 5) sink.push(raw.slice(pos, pos + 5));
  assert.equal(sink.finish().plans.length, 1);
  const incomplete = planNotices(isInitializerPlan);
  incomplete.push(raw.slice(0, raw.indexOf('CONTEXT') - 4));
  assert.throws(() => incomplete.finish(), /truncated nested plan/);
});

test('nested GC requires exact work and terminal visits and scoped header mode', () => {
  const mark = (label: string) => `NOTICE:  00000: c_gc_capture ${label}\n`;
  const discovery = notice('WITH page AS MATERIALIZED (...)');
  const reject = (reason: string): never => { throw new Error(reason); };
  const control = mark('0/work') + discovery + mark('0/terminal') + discovery;
  assert.equal(Object.keys(gcPlanVisits(control, 1, false, reject)).length, 2);
  assert.throws(() => gcPlanVisits(control, 2, false, reject), /partial nested GC plan visits/);
  assert.throws(() => gcPlanVisits(control.replace('0/work', '1/work'), 1, false, reject), /reordered/);
  assert.throws(() => gcPlanVisits(control, 1, true, reject), /missing nested GC plans/);
  const missingScope = notice('SELECT FROM public.unread_snapshots s FOR UPDATE SKIP LOCKED', node('LockRows'));
  assert.throws(() => gcPlanVisits(mark('0/work') + discovery + missingScope + mark('0/terminal') + discovery,
    1, true, reject), /not the scoped FOR UPDATE/);
});
