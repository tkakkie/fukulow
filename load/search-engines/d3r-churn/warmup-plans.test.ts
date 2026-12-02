import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allPages } from '../d3r/engine.ts';
import { productionPath } from '../d3r/path.ts';
import { appSessionArguments } from '../bench.ts';
import { queries } from './design.ts';
import { SessionError } from './session.ts';
import { extractPlan, firstPagePlan, withWarmupPlans, type WarmupPlan } from './warmup-plans.ts';

test('diagnostic plan extraction keeps only node types and numeric execution counters', () => {
  const rows = extractPlan(JSON.stringify([{Plan: {
    'Node Type': 'Limit', 'Actual Rows': 50, 'Actual Loops': 1, 'Shared Hit Blocks': 5,
    'Output': ["'private message body'::text"],
    Plans: [{
      'Node Type': 'Index Only Scan', 'Shared Read Blocks': 9, 'Shared Dirtied Blocks': 0, 'Heap Fetches': 23,
      'Shared Written Blocks': 3, 'Filter': "body = 'private term'", 'Index Cond': "term = 'private term'",
      'Index Name': 'private index name',
    }, {'Node Type': 'Result', 'Actual Rows': 'private parameter'}],
  }, 'Query Text': 'SELECT private parameter', 'Planning Time': 0.01}]));
  assert.deepEqual(rows, [
    {'Node Type': 'Limit', 'Actual Rows': 50, 'Actual Loops': 1, 'Shared Hit Blocks': 5},
    {'Node Type': 'Index Only Scan', 'Shared Read Blocks': 9, 'Shared Dirtied Blocks': 0, 'Heap Fetches': 23},
    {'Node Type': 'Result'},
  ]);
  assert.throws(() => extractPlan('[{"Plan":{}}]'), /Missing diagnostic node type/);
});

test('the diagnostic uses the timed warm-up first page and a local timeout, with the session default intact', async () => {
  const {page} = productionPath();
  const setup = '[["00000000-0000-0000-0000-000000000001"],true]\n"test"';
  const scored: string[] = [];
  const diagnostic: string[] = [];
  await allPages(async text => {
    scored.push(text);
    return text.startsWith('BEGIN') ? setup : '';
  }, [1, 2], 'test', {}, true);
  await firstPagePlan(async text => {
    diagnostic.push(text);
    if (text.startsWith('BEGIN')) return setup;
    return text.startsWith('SET LOCAL') ? '[{"Plan":{"Node Type":"Limit"}}]' : '';
  }, page, 'test');
  assert.match(scored[0], /SET LOCAL statement_timeout = '2s';/);
  assert.equal(diagnostic[1], scored[0]);
  assert.equal(diagnostic[2], "SET LOCAL statement_timeout = '60s';\n" +
    'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON) ' + scored[1]);
  assert.equal(diagnostic[3], 'COMMIT;');
  assert.deepEqual(appSessionArguments, ['-e', 'PGOPTIONS=-c statement_timeout=10000']);
});

test('diagnostic failures keep the outcome and still attempt every query label once', async () => {
  const timeout = new SessionError('cancelled', {reason: 'statement_timeout', sqlstate: '57014'}, 60_000);
  const original = new Error('timed warm-up failed');
  for (const failed of [false, true]) {
    const records: WarmupPlan[] = [];
    let finished = false;
    const run = withWarmupPlans(async () => {
      finished = true;
      if (failed) throw original;
      return 'measured outcome';
    }, async (_, query) => {
      assert.ok(finished);
      if (query === queries[0][0]) throw timeout;
      if (query === queries[1][0]) throw new Error('private details');
      return [{'Node Type': 'Limit'}];
    }, records);
    if (failed) await assert.rejects(run, error => error === original);
    else assert.equal(await run, 'measured outcome');
    assert.deepEqual(records.map(record => record.query), queries.map(([query]) => query));
    assert.deepEqual(records.slice(0, 2), [
      {query: queries[0][0], status: 'timeout'}, {query: queries[1][0], status: 'error'},
    ]);
    assert.ok(!JSON.stringify(records).includes('private details'));
  }
});
