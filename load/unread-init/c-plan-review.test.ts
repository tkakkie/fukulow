import assert from 'node:assert/strict';
import test from 'node:test';
import { cMatrix } from './c-fixture.ts';
import { emptyReview, reviewPlanSeries } from './c-match-review.ts';
import { densityCutoff, densityIssues, isInitializerPlan } from './c-nested-writer.ts';
import { planNotices } from './c-explain-log.ts';
import { gcPlanVisits } from './c-gc-plans.ts';
import { gcCall, noCursor } from './c-gc.ts';
import { gcChunk } from './c-accounting.ts';
import { comparePlans, requirePlannerDefaults, tempIo, type PlanNode } from './c-plan-review.ts';
import { cPlanFlags, planGate } from './c-plans.ts';
import type { Plan } from './plans.ts';
import { org } from './sql.ts';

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

test('a materialized Channel-position scan beside the page Limit counts all filtered rows', () => {
  const positions = node('Nested Loop', {
    'Subplan Name': 'CTE page_positions',
    Plans: [
      node('Limit', { 'Parent Relationship': 'Outer', 'Actual Rows': 51 }),
      node('Materialize', {
        'Parent Relationship': 'Inner',
        'Actual Loops': 51,
        Plans: [node('Seq Scan', {
          'Relation Name': 'channel_read_positions', 'Rows Removed by Filter': 85,
          ...{ Filter: '(organization_id = $1 AND channel_id = $4 AND member_id = $2)' },
        })],
      }),
    ],
  });
  assert.deepEqual(cPlanFlags(plan(positions), 'projection', 1000, 1, 51), [{
    kind: 'broad-rescan', node: 'Seq Scan channel_read_positions', detail: 'position scan exceeds bounded page work',
  }]);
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

test('nested notices may span chunks but truncated JSON cannot pass collection', () => {
  const raw = notice('WITH admitted AS MATERIALIZED (...)');
  const sink = planNotices(isInitializerPlan);
  for (let pos = 0; pos < raw.length; pos += 5) sink.push(raw.slice(pos, pos + 5));
  assert.equal(sink.finish().plans.length, 1);
  const incomplete = planNotices(isInitializerPlan);
  incomplete.push(raw.slice(0, raw.indexOf('CONTEXT') - 4));
  assert.throws(() => incomplete.finish(), /truncated nested plan/);
});

const gcMark = (label: string) => `NOTICE:  00000: c_gc_capture ${label}\n`;
const gcScope = notice(`SELECT set_config('fukulow.organization_id',${org}::text,true)`);
const gcDiscovery = notice('WITH page AS MATERIALIZED (...)');
const gcOuter = (cursor: string) => notice(`SELECT coalesce(json_agg(q),'[]') FROM (${gcCall(cursor)}) q;`);
const terminalCursor = "'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,0::bigint,NULL::uuid";
const gcTerminal = (i: number) => gcMark(`${i}/terminal`) + gcScope + gcDiscovery + gcOuter(terminalCursor);
const reject = (reason: string): never => { throw new Error(reason); };

test('nested GC rejects unknown, duplicate, missing and misplaced visit plans', () => {
  const initial = { own: 0, totals: 0 };
  const work = gcMark('0/work') + gcScope + gcDiscovery + gcOuter(noCursor);
  const control = work + gcTerminal(0);
  const check = (raw: string) => gcPlanVisits(raw, [terminalCursor], initial, reject);
  const plans = check(control);
  assert.equal(Object.keys(plans).length, 6);
  assert.equal(plans['0/work/discovery/1']['Execution Time'], 1);
  assert.throws(() => gcPlanVisits(control, [terminalCursor, terminalCursor], initial, reject), /partial nested GC plan visits/);
  assert.throws(() => check(control.replace('0/work', '1/work')), /reordered/);
  assert.throws(() => check(control.replace(gcDiscovery, '')), /missing nested GC plan at 0\/work\/discovery/);
  assert.throws(() => check(control.replace(gcDiscovery, gcDiscovery.repeat(2))), /extra nested GC plan at 0\/work\/discovery/);
  assert.throws(() => check(work + notice('SELECT 1;') + gcTerminal(0)), /unexpected nested GC statement/);
  assert.throws(() => check(control + notice('DELETE FROM public.unread_snapshots s')), /extra nested GC plan at 0\/terminal\/delete-header/);
});

test('nested GC distinguishes full own chunks and final deletes with repeated foreign-key probes', () => {
  const header = 'SELECT FROM public.unread_snapshots s WHERE (s.organization_id, s.channel_id, s.frontier, s.snapshot_id)' +
    ' = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id) FOR UPDATE SKIP LOCKED';
  const active = notice('SELECT candidate.channel_id, candidate.frontier, candidate.snapshot_id') +
    notice(header, node('LockRows')) + notice('EXISTS (SELECT FROM public.channel_read_positions p (...))') +
    notice('UPDATE public.unread_snapshots s SET retired_at = clock_timestamp()') +
    notice('WITH batch AS (...) DELETE FROM public.unread_snapshot_own d USING batch b');
  const keys = ['organization_id', 'channel_id', 'frontier', 'snapshot_id'];
  const fk = (table: string, columns: string[], direction: 'reference' | 'key') =>
    notice(`SELECT 1 FROM ONLY "public"."${table}" x WHERE ${columns.map((column, i) =>
      direction === 'reference' ? `$${i + 1} OPERATOR(pg_catalog.=) "${column}"` :
        `"${column}" OPERATOR(pg_catalog.=) $${i + 1}`).join(' AND ')} FOR KEY SHARE OF x`);
  const totalKey = fk('unread_snapshot_totals', [...keys, 'topic_id'], 'key');
  const ownReference = fk('unread_snapshot_own', [...keys, 'topic_id'], 'reference');
  const final = (totalKey + ownReference).repeat(2) +
    notice('WITH batch AS (...) DELETE FROM public.unread_snapshot_totals d USING batch b') +
    fk('unread_snapshots', keys, 'key') + fk('unread_snapshot_totals', keys, 'reference') +
    fk('channel_read_positions', ['organization_id', 'channel_id', 'initial_seq', 'snapshot_id'], 'reference') +
    notice('DELETE FROM public.unread_snapshots s');
  const work = (i: number, statements: string) => gcMark(`${i}/work`) + gcScope + gcDiscovery + statements + gcOuter(noCursor) + gcTerminal(i);
  const log = work(0, active) + work(1, active + final);
  const check = (raw: string) => gcPlanVisits(raw, [terminalCursor, terminalCursor], { own: gcChunk, totals: 2 }, reject);
  const plans = check(log);
  assert.ok(plans['0/work/delete-own/1']);
  assert.ok(plans['1/work/fk-total-key/2']);
  assert.throws(() => check(log.replace(totalKey, '')), /missing nested GC plan at 1\/work\/fk-total-key/);
  assert.throws(() => check(log + totalKey), /extra nested GC plan at 1\/terminal\/fk-total-key/);
  assert.throws(() => check(log.replace(totalKey, totalKey.repeat(2))), /extra nested GC plan at 1\/work\/fk-total-key/);
  assert.throws(() => check(log.replace(' = (o, candidate.channel_id, candidate.frontier, candidate.snapshot_id)', '')),
    /not the scoped FOR UPDATE/);
});
