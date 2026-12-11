import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { noControl } from './c-control.ts';
import { recordFailure } from './c-fail-fast.ts';
import { frontier, type CPoint } from './c-fixture.ts';
import { compareOracles } from './c-gates.ts';
import { normalizedParents, readTrial } from './c-reads.ts';

const point: CPoint = { operation: 'public', topics: 10000, members: 1000, stratum: 'near-all-marked', lifecycle: false };
const channel = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const member = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const org = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const projection = (direction: string) => `SELECT '${direction}' AS direction, $7 AS capacity, $8 AS topics_only`;

async function runReads(mismatch = false, overflow = false, failedPlan?: (evidence: unknown, timed: unknown[]) => void) {
  const prepared = ['counts', 'projection', 'newer'].map(name => ({ name, custom_plans: 0, generic_plans: 0 }));
  const oracleQueries: string[] = [];
  const timed: [string, string][] = [];
  const session = { async query(sql: string) {
    if (sql.includes("SELECT json_build_object('org'")) {
      return JSON.stringify({ org, member, revision: 0, channel, channels: `{${channel}}`, w: 2 * point.topics + 3 });
    }
    if (sql.includes(normalizedParents)) return '[]';
    if (sql.includes('FROM pg_prepared_statements')) return JSON.stringify(prepared);
    if (sql.includes('jsonb_agg(to_jsonb(q)')) {
      const fixed = /'(older|newer)' AS direction, (\d+) AS capacity, false AS topics_only/.exec(sql);
      if (!fixed) return '[]';
      oracleQueries.push(sql);
      const capacity = Number(fixed[2]);
      const count = overflow ? capacity : Math.min(120, capacity);
      return JSON.stringify(Array.from({ length: count }, (_, i) => ({ last_seq: i + 1,
        unread_count: Number(mismatch && i === 119) })));
    }
    return [...sql.matchAll(/force_(custom|generic)_plan'[\s\S]*?EXECUTE (counts|projection|newer)\(([^;]+)\);/g)]
      .map(([, mode, query, args]) => {
        const counter = prepared.find(row => row.name === query)!;
        counter[mode === 'custom' ? 'custom_plans' : 'generic_plans']++;
        timed.push([query, args]);
        const plan = failedPlan
          ? { 'Node Type': 'Seq Scan', 'Relation Name': 'messages' }
          : { 'Node Type': 'Result' };
        return JSON.stringify([{ 'Execution Time': 1, Plan: { ...plan, 'Actual Rows': 1, 'Actual Loops': 1 } }]);
      }).join('\n');
  } };
  const dir = mkdtempSync(join(tmpdir(), 'c-reads-test-'));
  try {
    const trial = await readTrial({ sql: () => '' }, 'test', session, session, point,
      { counts: 'SELECT $4 AS channels', projection: projection('older'), newer: projection('newer') }, 2,
      stage => join(dir, `${stage}.jsonl.gz`), recordFailure(noControl, evidence => {
        if (!failedPlan) assert.fail('unexpected structural plan failure');
        failedPlan(evidence, timed);
      }));
    return { ...trial, oracleQueries, timed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('fixed-W oracles compare rows beyond the timed page in both directions at every stage', async () => {
  const [eager, candidate] = await Promise.all([runReads(), runReads(true)]);
  const sections = ['baseline', 'sparse', 'near-all'].flatMap(stage => ['older', 'newer'].map(direction => `${stage}/old-W/${direction}`));
  assert.deepEqual(compareOracles(point, eager.oracle, candidate.oracle), sections);
  assert.equal(eager.oracleQueries.length, sections.length);
  for (const sql of eager.oracleQueries) assert.match(sql, /10002 AS capacity, false AS topics_only/);
  const timed = eager.timed.filter(([, args]) => args.endsWith(',false,NULL::uuid'));
  assert.equal(timed.length, sections.length * 2 * 3);
  const w = frontier(point) + 1 + point.topics / 2;
  for (const [query, args] of timed) {
    const boundary = query === 'newer' ? frontier(point) - 1 : w;
    assert.ok(args.endsWith(`,${w},${boundary},51,false,NULL::uuid`));
  }
});

test('fixed-W oracle rejects results that hit the fixture row bound', async () => {
  await assert.rejects(runReads(false, true), /fixed-W oracle exceeded fixture row bound/);
});

test('the first captured valid structural failure stops before another read cell starts', async () => {
  let retained: unknown;
  await assert.rejects(runReads(false, false, (evidence, timed) => {
    retained = evidence;
    assert.equal(timed.length, 2); // Warmup and the first measured execution.
    assert.ok(timed.every(entry => (entry as [string, string])[0] === 'counts'));
  }), /read plan exceeded a structural limit/);
  assert.match(JSON.stringify(retained), /messages/);
});
