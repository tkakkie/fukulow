import assert from 'node:assert/strict';
import test from 'node:test';
import type { Explain, ExplainNode } from './explain.ts';
import { delta, knownColdDelta, knownDelta, type Stats } from './stats.ts';

test('preflight compares both reads and hits, and rejects unrelated message I/O or a reset', () => {
  const empty = {read: 0, hit: 0};
  const start: Stats = {termHeap: empty, termIndex: {read: 10, hit: 12}, messageHeap: empty,
    messageIndexes: empty, sharedRead: 10};
  const after: Stats = {...start, termHeap: {read: 2, hit: 1}, termIndex: {read: 13, hit: 16}, sharedRead: 15};
  const plan = {sharedReads: 5, nodes: [{hits: 5}]};
  const observed = delta(start, after);
  assert.equal(observed.sharedRead, 5);
  assert.ok(knownDelta(observed, plan));
  assert.ok(!knownDelta(observed, {...plan, sharedReads: 6}));
  assert.ok(!knownDelta(observed, {...plan, nodes: [{hits: 6}]}));
  assert.ok(!knownDelta(observed, {...plan, sharedReads: 4}));
  assert.ok(!knownDelta(observed, {...plan, nodes: [{hits: 4}]}));
  assert.ok(!knownDelta({...observed, messageHeap: {read: 1, hit: 0}}, plan));
  assert.throws(() => delta(after, start), /reset/);
});

const empty = {read: 0, hit: 0};
const r5: Stats = {termHeap: {read: 1533, hit: 18437}, termIndex: {read: 544, hit: 111},
  messageHeap: empty, messageIndexes: empty, sharedRead: 0};
const scan: ExplainNode = {'Node Type': 'Index Only Scan', 'Relation Name': 'message_search_terms',
  'Actual Rows': 16384, 'Actual Loops': 2, 'Shared Read Blocks': 2076, 'Shared Hit Blocks': 18548};
const coldPlan: Explain = {Plan: {...scan, 'Node Type': 'Sort', 'Relation Name': undefined,
  'Shared Hit Blocks': 18551, Plans: [scan]}, Planning: {'Shared Read Blocks': 10, 'Shared Hit Blocks': 194},
  'Execution Time': 1, 'Planning Time': 1};

test('r5 cold delta uses leaf relation buffers and separately records the planning allowance', () => {
  assert.deepEqual(knownColdDelta(r5, coldPlan), {ok: true, details: {stats: r5, terms: {read: 2077, hit: 18548},
    scan: {read: 2076, hit: 18548}, planning: {read: 10, hit: 194}}});
  const part = {...scan, 'Shared Read Blocks': 1038, 'Shared Hit Blocks': 9274};
  const gather = {...coldPlan.Plan, 'Node Type': 'Gather', Plans: [part]};
  const initPlan = {...coldPlan.Plan, 'Node Type': 'Aggregate', 'Parent Relationship': 'InitPlan', Plans: [part]};
  const other = {...scan, 'Relation Name': 'pg_class'};
  const nested = {...coldPlan.Plan, Plans: [gather, initPlan, other]};
  assert.ok(knownColdDelta(r5, {...coldPlan, Plan: nested}).ok);
});

test('cold delta includes bitmap index buffers in the bitmap heap scan once', () => {
  const bitmapIndex = {...scan, 'Node Type': 'Bitmap Index Scan', 'Relation Name': undefined,
    'Index Name': 'message_search_terms_lookup', 'Parent Relationship': 'Outer',
    'Shared Read Blocks': 544, 'Shared Hit Blocks': 111};
  const Plan = {...scan, 'Node Type': 'Bitmap Heap Scan', Plans: [bitmapIndex]};
  const result = knownColdDelta(r5, {...coldPlan, Plan});
  assert.deepEqual(result.details.scan, {read: 2076, hit: 18548});
  assert.ok(result.ok);
});

test('cold delta excludes catalog buffers from scan-attached InitPlans and SubPlans', () => {
  const initPlan = {...scan, 'Relation Name': 'pg_class', 'Parent Relationship': 'InitPlan',
    'Shared Read Blocks': 20, 'Shared Hit Blocks': 200};
  const subPlan = {...initPlan, 'Parent Relationship': 'SubPlan', 'Shared Read Blocks': 30, 'Shared Hit Blocks': 300};
  const Plan = {...scan, 'Shared Read Blocks': 2126, 'Shared Hit Blocks': 19048, Plans: [initPlan, subPlan]};
  const result = knownColdDelta(r5, {...coldPlan, Plan});
  assert.deepEqual(result.details.scan, {read: 2076, hit: 18548});
  assert.ok(result.ok);
});

test('cold delta counts a term scan inside an attached SubPlan once', () => {
  const term = {...scan, 'Shared Read Blocks': 20, 'Shared Hit Blocks': 200};
  const catalog = {...term, 'Relation Name': 'pg_class', 'Shared Read Blocks': 4, 'Shared Hit Blocks': 40};
  const subPlan = {...coldPlan.Plan, 'Node Type': 'Nested Loop', 'Parent Relationship': 'SubPlan',
    'Shared Read Blocks': 24, 'Shared Hit Blocks': 240, Plans: [term, catalog]};
  const Plan = {...scan, 'Shared Read Blocks': 2080, 'Shared Hit Blocks': 18588, Plans: [subPlan]};
  const result = knownColdDelta(r5, {...coldPlan, Plan});
  assert.deepEqual(result.details.scan, {read: 2076, hit: 18548});
  assert.ok(result.ok);
});

test('cold delta enforces independent inclusive read and hit bounds and no message accesses', () => {
  const at = (read: number, hit: number) => knownColdDelta({...r5, termHeap: {read, hit}}, coldPlan).ok;
  assert.ok(at(1542, 18631));
  assert.ok(!at(1543, 18631));
  assert.ok(!at(1542, 18632));
  assert.ok(!at(1531, 18437));
  assert.ok(!at(1533, 18436));
  assert.ok(!knownColdDelta({...r5, messageIndexes: {read: 0, hit: 1}}, coldPlan).ok);
  assert.ok(!knownColdDelta({...r5, termHeap: {read: 2077, hit: 18548}, termIndex: empty}, coldPlan).ok);
});

test('cold delta requires a plan with term scans and both planning counters', () => {
  assert.ok(!knownColdDelta(r5).ok);
  assert.ok(!knownColdDelta(r5, {...coldPlan, Plan: {...coldPlan.Plan, Plans: []}}).ok);
  assert.ok(!knownColdDelta(r5, {...coldPlan, Planning: undefined}).ok);
  assert.ok(!knownColdDelta(r5, {...coldPlan, Planning: {'Shared Read Blocks': 10}}).ok);
});
