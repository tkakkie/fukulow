import assert from 'node:assert/strict';
import test from 'node:test';
import { freeze, loadManifest } from './manifest.ts';
import { assertPlantedCost, planFacts } from './plan.ts';

const root = {'Node Type': 'Nested Loop', 'Actual Rows': 1, 'Actual Loops': 1, 'Shared Hit Blocks': 35, 'Shared Read Blocks': 2};
const lookup = {'Node Type': 'Index Only Scan', 'Index Name': 'message_search_terms_lookup',
  'Actual Rows': .2, 'Actual Loops': 5, 'Heap Fetches': 3, 'Shared Hit Blocks': 16};
const plan = (node = lookup, parent = root) => planFacts([{Plan: {...parent, Plans: [node]}}]);

test('the plan gate compares node types, index names and executed lookup rows', () => {
  const a = plan();
  assert.notEqual(a.shape, plan({...lookup, 'Node Type': 'Index Scan'}).shape);
  assert.notEqual(a.shape, plan({...lookup, 'Index Name': 'another_lookup'}).shape);
  assert.notEqual(a.shape, plan({...lookup, 'Actual Rows': .4}).shape);
  assert.notEqual(a.shape, plan({...lookup, 'Actual Loops': 10}).shape);
  assert.equal(a.shape, plan({...lookup, 'Actual Rows': .5, 'Actual Loops': 2}).shape);
});

test('shared buffers and heap fetches are report-only', () => {
  const a = plan();
  const b = plan({...lookup, 'Heap Fetches': 9}, {...root, 'Shared Hit Blocks': 90, 'Shared Read Blocks': 7});
  assert.equal(a.shape, b.shape);
  assert.deepEqual([a.sharedHit, a.sharedRead, a.heapFetches], [35, 2, 3]);
  assert.deepEqual([b.sharedHit, b.sharedRead, b.heapFetches], [90, 7, 9]);
});

test('lookup rows sum every executed lookup row for the planted-cost guard', () => {
  assert.equal(plan().lookupRows, 1);
  assert.equal(plan({...lookup, 'Actual Rows': 27, 'Actual Loops': 5}).lookupRows, 135);
});

test('the planted-cost guard stops P when the many arm does not read K more lookup rows', () => {
  const few = {lookupRows: 10};
  for (const k of freeze.smokeCandidates) {
    assert.doesNotThrow(() => assertPlantedCost(few, {lookupRows: few.lookupRows + k}, k));
    assert.throws(() => assertPlantedCost(few, {lookupRows: few.lookupRows + k - 1}, k), /not on the page path/);
  }
  assert.throws(() => assertPlantedCost(few, {lookupRows: 12}, 128), /not on the page path/);
});

test('the planted-cost guard ignores driving CTE rows and counts page lookups', () => {
  const k = loadManifest().frozen.positiveK!;
  const facts = (extraDriving: number, extraPage: number) => planFacts([{Plan: {...root, Plans: [
    {...root, 'Subplan Name': 'CTE driving', Plans: [{...root, Plans: [
      {...lookup, 'Actual Rows': 2 + extraDriving, 'Actual Loops': 1},
    ]}]},
    {...root, 'Subplan Name': 'CTE candidates', Plans: [
      {...lookup, 'Actual Rows': 1 + extraPage, 'Actual Loops': 1},
    ]},
  ]}}]);
  const few = facts(0, 0);
  assert.equal(few.lookupRows, 1);
  for (const extraDriving of [k, 2 * k]) {
    const many = facts(extraDriving, 0);
    assert.equal(many.lookupRows, few.lookupRows);
    assert.notEqual(many.shape, few.shape);
    assert.throws(() => assertPlantedCost(few, many, k), /not on the page path/);
  }
  const many = facts(2 * k, k);
  assert.equal(many.lookupRows, 1 + k);
  assert.doesNotThrow(() => assertPlantedCost(few, many, k));
});
