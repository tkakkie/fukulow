import assert from 'node:assert/strict';
import test from 'node:test';
import { planFacts, readExplain, type Explain, type ExplainNode } from './explain.ts';

const node = (type: string, ms: number, rows: number, loops: number, extras?: Partial<ExplainNode>): ExplainNode =>
  ({'Node Type': type, 'Actual Total Time': ms, 'Actual Rows': rows, 'Actual Loops': loops, ...extras});
const index = (alias: string, rows: number, loops: number, ms: number) => node('Index Only Scan', ms, rows, loops, {
  'Index Name': 'message_search_terms_lookup', Alias: alias, 'Index Cond': '(organization_id = $1 AND created_at < $5)',
  'Heap Fetches': 7, 'Shared Read Blocks': 2, 'Shared I/O Read Time': 0.3,
});
const scope = () => node('Function Scan', 1, 224, 1, {Alias: 'scope'});
const limit = (scan: ExplainNode) => node('Limit', 3, 21, 224, {Plans: [scan]});
const messages = () => node('Index Scan', 1, 1, 21, {'Relation Name': 'messages',
  Plans: [node('Result', 0.5, 1, 21)]});

// Reduced JSON shapes model the bounded and fallback branches, with distinct
// children for the optional #1320 driver selection and ordered probe list.
function shape(selection: boolean, fallback = true): Explain {
  const bounded = node('Nested Loop', 100, 21, 1, {'Subplan Name': 'CTE bounded_page', 'Parent Relationship': 'InitPlan',
    Plans: [index('o_1', 1, 2490, 0.01), messages()]});
  const candidates = node('Nested Loop', 800, 4704, 1, {'Subplan Name': 'CTE candidates', 'Parent Relationship': 'InitPlan',
    Plans: [scope(), limit(index('t', 21, 224, 2))]});
  const append = node('Append', 160, 21, 1, {Plans: [
    node('Result', 1, 21, 1, {'Parent Relationship': 'Member', Plans: [node('CTE Scan', 0.5, 21, 1, {'CTE Name': 'bounded_page'})]}),
    node('Nested Loop', fallback ? 150 : 0, 1, Number(fallback), {'Parent Relationship': 'Member', Plans: [
      scope(), limit(node('Nested Loop', 2, 1, Number(fallback), {Plans: [index('t', 2, Number(fallback), 1)]})),
    ]}),
  ]});
  const driving = node('Nested Loop', 140, 1, 1, {'Subplan Name': 'CTE driving', 'Parent Relationship': 'InitPlan',
    Plans: [node('Aggregate', 65, 1, 2,
      {Plans: [node('Limit', 60, 16384, 2, {Plans: [index('t', 999, 44, 1)]})]})]});
  const probeList = node('Aggregate', 5, 1, 1, {'Subplan Name': 'CTE other_terms', 'Parent Relationship': 'InitPlan'});
  return {Plan: node('Limit', 1500, 21, 1, {'Shared Read Blocks': 60, 'Shared I/O Read Time': 15,
    Plans: [...(selection ? [driving] : []), probeList, candidates, bounded, append]}),
  'Execution Time': 1510, 'Planning Time': 10};
}

test('maps parent and current Search shapes, including fallback and loop-scaled exclusive times', () => {
  const current = planFacts(readExplain(JSON.stringify([shape(true)])));
  assert.deepEqual(current.counters, {selection: 32768, driving: 4706, probes: 2490, visits: 21});
  assert.equal(current.nodes.filter(n => n.component === 'driving' && n.fallback).length, 1);
  assert.equal(current.components.selection, 140);
  assert.equal(current.components.probeList, 5);
  assert.equal(current.components.messages, 21);
  assert.equal(current.fallbackMs, 150);
  assert.equal(current.sharedReads, 60);
  assert.equal(current.ioReadMs, 15);
  assert.ok(current.generic && current.eligibleShape);
  const before = planFacts(shape(false, false));
  assert.equal(before.counters.selection, 0);
  assert.equal(before.counters.driving, 4704);
  assert.ok(before.generic && before.eligibleShape);
});

test('rejects a custom driving plan, sequential scan and a missing per-Channel Limit', () => {
  const custom = shape(true);
  custom.Plan.Plans![2].Plans![1].Plans![0]['Index Cond'] = "(organization_id = 'x')";
  assert.ok(!planFacts(custom).generic);
  const seq = shape(true);
  seq.Plan.Plans!.push(node('Seq Scan', 1, 1, 1));
  assert.ok(!planFacts(seq).eligibleShape);
  const unbounded = shape(true);
  unbounded.Plan.Plans![2].Plans![1] = index('t', 21, 224, 2);
  assert.ok(!planFacts(unbounded).eligibleShape);
});
