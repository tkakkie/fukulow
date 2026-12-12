import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizePlans, type Explain } from './counts-explain-plan.ts';

test('exclusive time subtracts loop-weighted child time and buffers are already cumulative', () => {
  const makePlan = (total: number): Explain => ({
    'Execution Time': total + 1,
    Plan: {
      'Node Type': 'Subquery Scan', Alias: 'main', 'Actual Total Time': total, 'Actual Loops': 1,
      Plans: [{
        'Node Type': 'Aggregate', 'Parent Relationship': 'SubPlan', 'Subplan Name': 'SubPlan 1',
        'Actual Total Time': 2, 'Actual Loops': 3, Output: ['count(*)'],
        Plans: [{
          'Node Type': 'Index Only Scan', 'Relation Name': 'message_mentions', 'Actual Total Time': 1, 'Actual Loops': 3,
          'Shared Hit Blocks': 12, 'Filter': "organization_id = NULLIF(current_setting('fukulow.organization_id'::text, true), '')::uuid",
        }],
      }],
    },
  });
  const summary = summarizePlans([makePlan(8), makePlan(10)]);
  const range = summary.nodes.find(row => row.description.includes('Index Only Scan'))!;
  assert.equal(range.bucket, 'Mention ranges');
  assert.deepEqual(range.exclusiveMs, { median: 3, p95: 3 });
  assert.deepEqual(range.loops, { median: 3, p95: 3 });
  assert.deepEqual(range.rlsExpressionFields, ['Filter']);
  assert.deepEqual(summary.rlsHostingNodesMs, { median: 3, p95: 3 });
  assert.deepEqual(range.inclusiveBuffers['Shared Hit'], { median: 12, p95: 12 });
  assert.deepEqual(summary.buckets, [
    { bucket: 'Channel laterals', exclusiveMs: { median: 3, p95: 4 } },
    { bucket: 'Mention ranges', exclusiveMs: { median: 6, p95: 6 } },
  ]);
});

test('a materialized CTE with multiple consumers keeps its time at the InitPlan', () => {
  const summary = summarizePlans([{
    'Execution Time': 21,
    Plan: {
      'Node Type': 'Append', 'Actual Total Time': 20, 'Actual Loops': 1,
      Plans: [
        { 'Node Type': 'Result', 'Subplan Name': 'CTE unread_topics', 'Actual Total Time': 5, 'Actual Loops': 1 },
        { 'Node Type': 'CTE Scan', 'CTE Name': 'unread_topics', 'Actual Total Time': 8, 'Actual Loops': 1 },
        { 'Node Type': 'CTE Scan', 'CTE Name': 'unread_topics', 'Actual Total Time': 2, 'Actual Loops': 1 },
      ],
    },
  }]);
  assert.deepEqual(Object.fromEntries(summary.buckets.map(row => [row.bucket, row.exclusiveMs.median])),
    { 'Other': 5, 'Unread Topic candidates': 5, 'Topic laterals': 10 });
});

test('flattened laterals are attributed and a nested materialized CTE is charged once', () => {
  const summary = summarizePlans([{
    'Execution Time': 41,
    Plan: {
      'Node Type': 'Nested Loop', 'Actual Total Time': 40, 'Actual Loops': 1,
      Plans: [
        { 'Node Type': 'Result', Output: ['CASE WHEN p.read_seq > 0 THEN p.read_ordinal END'], 'Actual Total Time': 2, 'Actual Loops': 4 },
        { 'Node Type': 'Aggregate', 'Actual Total Time': 7, 'Actual Loops': 4, Plans: [
          { 'Node Type': 'Result', 'Parent Relationship': 'InitPlan', 'Subplan Name': 'CTE unread_topics',
            'Actual Total Time': 2, 'Actual Loops': 4 },
          { 'Node Type': 'CTE Scan', 'CTE Name': 'unread_topics', 'Actual Total Time': 4, 'Actual Loops': 4 },
        ] },
      ],
    },
  }]);
  const scan = summary.nodes.find(row => row.description.startsWith('CTE Scan'));
  assert.equal(scan?.exclusiveMs.median, 8);
  assert.deepEqual(Object.fromEntries(summary.buckets.map(row => [row.bucket, row.exclusiveMs.median])),
    { 'Other': 4, 'Unread Topic candidates': 8, 'Channel laterals': 8, 'Topic laterals': 20 });
});
