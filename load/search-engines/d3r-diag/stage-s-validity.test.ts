import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureFingerprint, matchingCycles, sameVacuumCounts, visibleTail } from './stage-s-validity.ts';
import { fingerprintV1 } from './validity.ts';

const id = 'T1-224-V1';
const counters = fingerprintV1[id];
const mismatch = {...counters, selection: counters.selection + 1};
const visibility = {pages: 10_000, allVisible: 10_000, vacuum: 1, autovacuum: 0, statsReset: null};
const completed = {outcome: 'completed', counters} as const;
const different = {...completed, counters: mismatch};
const guarded = {outcome: '> 60 s'} as const;

test('the reused 18k fixture fingerprint must match the frozen anchor and the report', () => {
  assert.ok(fixtureFingerprint(id, 'A', [completed, completed, completed], counters));
  assert.equal(fixtureFingerprint(id, 'A', [completed, completed, different], counters), false);
  assert.equal(fixtureFingerprint(id, 'A', [different, different, different], mismatch), false);
  assert.equal(fixtureFingerprint(id, 'A', [completed, guarded, completed], counters), false);
  assert.equal(fixtureFingerprint(id, 'T', [guarded, different, different], mismatch), false);
});

test('only guarded Block T cycles may lack counters', () => {
  const margin = 'M-L8-224-V1';
  assert.ok(fixtureFingerprint(margin, 'T', [guarded, guarded, guarded], null));
  assert.ok(fixtureFingerprint(margin, 'T', [guarded, completed, completed], counters));
  assert.equal(fixtureFingerprint(margin, 'T', [guarded, completed, completed], null), false);
  assert.equal(fixtureFingerprint(margin, 'T', [guarded, completed, different], counters), false);
  assert.equal(fixtureFingerprint(margin, 'T', [guarded, completed, undefined], counters), false);
  assert.equal(fixtureFingerprint(margin, 'T', [guarded, completed, {outcome: 'completed'}], counters), false);
  assert.equal(fixtureFingerprint(margin, 'T', [guarded, guarded, {outcome: 'search_timeout'}], null), false);
});

test('the not-all-visible page difference must be within 1% of appended pages', () => {
  assert.ok(visibleTail(0, 10_000, visibility));
  assert.equal(visibleTail(0, 10_000, {...visibility, allVisible: 9_999}), false);
  assert.equal(visibleTail(3000, 10_000, visibility), false);
  assert.ok(visibleTail(3000, 10_000, {...visibility, pages: 10_100, allVisible: 10_001}));
  assert.equal(visibleTail(3000, 10_000, {...visibility, pages: 10_100, allVisible: 10_002}), false);
  assert.equal(visibleTail(3000, 10_000, {...visibility, pages: 10_100, allVisible: 9_998}), false);
});

test('either vacuum counter changing invalidates the level', () => {
  assert.ok(sameVacuumCounts(visibility, visibility));
  assert.equal(sameVacuumCounts(visibility, {...visibility, vacuum: 2}), false);
  assert.equal(sameVacuumCounts(visibility, {...visibility, autovacuum: 1}), false);
  assert.equal(sameVacuumCounts(visibility, {...visibility, statsReset: 'reset'}), false);
});

test('every one of the three cycles must have identical counters', () => {
  assert.ok(matchingCycles([counters, counters, counters]));
  assert.equal(matchingCycles([counters, mismatch, counters]), false);
  assert.equal(matchingCycles([counters, counters, undefined]), false);
  assert.equal(matchingCycles([counters, counters]), false);
});
